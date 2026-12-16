/**
 * Page Publisher
 *
 * Client for the Cloudflare pages-share Worker (workers/pages). Owns the
 * local half of the publish/update/unpublish flow:
 *
 *   publish    → POST bundle → store admin token in the credential vault →
 *                write the local share pointer (page.json, atomic)
 *   republish  → PUT new revision with the vault token
 *   password   → PUT metadata-only change (set/clear) with the vault token
 *   unpublish  → DELETE with the vault token → clear pointer + vault entry
 *
 * Trust boundaries:
 *   - The admin token is a 256-bit capability minted by the Worker and
 *     returned exactly once; it lives only in the credential vault under
 *     `page_publish_token::{workspaceId}::{pageId}` and in the Authorization
 *     header of update/delete requests. It is never written to page.json,
 *     logs, or errors.
 *   - The password is forwarded once over HTTPS on set and never persisted,
 *     logged, or echoed back.
 *   - If the vault write fails right after a create, the remote publication
 *     is deleted immediately so no unmanageable public copy is left behind.
 *
 * Gating: publish/republish/password call `assertSharingAllowed('pages')`
 * with the API base they are about to use, so they are refused unless the
 * user turned Pages publishing on in Settings and confirmed that destination
 * host (and the operator has not set CRAFT_FEATURE_PAGES_SHARING=0).
 * Unpublish deliberately is not gated, so turning sharing off never strands a
 * published page (design §12).
 */

import type { PageConfig, PageShareInfo } from '@craft-agent/core';
import {
  assertSharingAllowed,
  DEFAULT_PAGES_SHARE_API_BASE_URL,
  existingShareAllowedHosts,
  normalizeShareBaseUrl,
  resolveExistingShareTarget,
  resolvePagesShareBaseUrl,
  shareHostOf,
  SharingError,
} from '../sharing/index.ts';
import { deletePage, loadPageConfig, setPageShareState } from './storage.ts';
import { pruneWorkspacePageGroups } from './group-storage.ts';
import { buildPageShareBundle, PageShareError } from './share-bundle.ts';

/** Default publication API base (upstream; the agents-router forwards /p/* to the Worker) */
export { DEFAULT_PAGES_SHARE_API_BASE_URL };

/**
 * Resolve the publication API base URL. `CRAFT_PAGES_SHARE_API_URL` overrides
 * it (a self-hosted endpoint, or a local Worker such as
 * http://localhost:8787/p/api).
 */
export function resolvePagesShareApiBaseUrl(): string {
  return resolvePagesShareBaseUrl();
}

/** Minimal vault seam so tests can run without the real CredentialManager */
export interface PagePublishTokenStore {
  get(workspaceId: string, pageId: string): Promise<string | null>;
  /** `apiBaseUrl`: the publication API base the token belongs to, kept next to it */
  set(workspaceId: string, pageId: string, token: string, apiBaseUrl?: string): Promise<void>;
  delete(workspaceId: string, pageId: string): Promise<boolean>;
  /**
   * API base stored next to the token (null for tokens stored before 1.0.2,
   * or a store that doesn't record it). The vault is the source of truth:
   * page.json is in the workspace, where the agent can edit it (#71).
   */
  getApiBaseUrl?(workspaceId: string, pageId: string): Promise<string | null>;
}

/**
 * Production token store backed by the encrypted credential vault
 * (`page_publish_token::{workspaceId}::{pageId}`).
 */
export function createCredentialPagePublishTokenStore(): PagePublishTokenStore {
  const credentialId = (workspaceId: string, pageId: string) =>
    ({ type: 'page_publish_token', workspaceId, name: pageId }) as const;
  return {
    async get(workspaceId, pageId) {
      const { getCredentialManager } = await import('../credentials/index.ts');
      const stored = await getCredentialManager().get(credentialId(workspaceId, pageId));
      return stored?.value ?? null;
    },
    async set(workspaceId, pageId, token, apiBaseUrl) {
      const { getCredentialManager } = await import('../credentials/index.ts');
      await getCredentialManager().set(credentialId(workspaceId, pageId), apiBaseUrl ? { value: token, apiBaseUrl } : { value: token });
    },
    async getApiBaseUrl(workspaceId, pageId) {
      const { getCredentialManager } = await import('../credentials/index.ts');
      const stored = await getCredentialManager().get(credentialId(workspaceId, pageId));
      return stored?.apiBaseUrl ?? null;
    },
    async delete(workspaceId, pageId) {
      const { getCredentialManager } = await import('../credentials/index.ts');
      return getCredentialManager().delete(credentialId(workspaceId, pageId));
    },
  };
}

export interface PagePublisherOptions {
  tokenStore: PagePublishTokenStore;
  /** Injectable for tests (defaults to global fetch) */
  fetchFn?: typeof fetch;
  /** Publication API base, e.g. https://thecraftagents.com/p/api */
  apiBaseUrl?: string;
  log?: (message: string) => void;
  /**
   * Throws unless uploads to `apiBaseUrl` are allowed. Defaults to the
   * Settings opt-in (`assertSharingAllowed('pages', apiBaseUrl)`).
   */
  sharingGate?: (apiBaseUrl: string) => void;
  /** Hosts requests about existing publications may go to (default: `existingShareAllowedHosts('pages')`) */
  allowedHosts?: () => readonly string[];
}

export interface PublishPageOptions {
  /** Publish the current data snapshot alongside the HTML (default false) */
  includeData: boolean;
  /** Optional viewer password, applied at create time only */
  password?: string;
  /** Required when the page has approved source-action grants */
  viewOnlyAcknowledged?: boolean;
}

export interface UnpublishResult {
  config: PageConfig;
  /**
   * Set when local state was cleared without remote confirmation (vault token
   * missing) — the public copy may still exist until it is garbage-collected.
   */
  warning?: 'remote-copy-may-remain';
}

interface WorkerPublicationResponse {
  id: string;
  url: string;
  revision: string;
  adminToken?: string;
  passwordProtected: boolean;
  status: 'published' | 'unpublished';
  updatedAt: number;
}

const ERROR_BODY_MAX_CHARS = 300;

export class PagePublisher {
  private readonly tokenStore: PagePublishTokenStore;
  private readonly fetchFn: typeof fetch;
  private readonly apiBaseUrl: string;
  private readonly log: (message: string) => void;
  private readonly sharingGate: (apiBaseUrl: string) => void;
  private readonly allowedHosts: () => readonly string[];

  constructor(options: PagePublisherOptions) {
    this.tokenStore = options.tokenStore;
    this.fetchFn = options.fetchFn ?? fetch;
    this.apiBaseUrl = (options.apiBaseUrl ?? resolvePagesShareApiBaseUrl()).replace(/\/+$/, '');
    this.log = options.log ?? (() => {});
    this.sharingGate = options.sharingGate ?? ((apiBaseUrl) => assertSharingAllowed('pages', apiBaseUrl));
    this.allowedHosts = options.allowedHosts ?? (() => existingShareAllowedHosts('pages'));
  }

  /**
   * Publish a page: create a new publication, or upload a new revision when
   * one already exists. Returns the updated PageConfig (share pointer set).
   */
  async publish(
    workspaceRootPath: string,
    workspaceId: string,
    pageSlug: string,
    options: PublishPageOptions,
  ): Promise<PageConfig> {
    this.assertSharingEnabled();

    const config = this.requirePage(workspaceRootPath, pageSlug);
    const bundle = buildPageShareBundle(workspaceRootPath, pageSlug, {
      includeData: options.includeData,
      viewOnlyAcknowledged: options.viewOnlyAcknowledged,
    });

    const existingShare = config.share;
    if (existingShare) {
      const token = await this.tokenStore.get(workspaceId, config.id);
      if (!token) {
        throw new PageShareError(
          'PAGE_SHARE_TOKEN_MISSING',
          'The key for managing this page\'s public copy is missing from secure storage. Unpublish the page, then publish it again.',
        );
      }
      const target = await this.existingTarget(workspaceId, config.id, existingShare, { forUpload: true });
      return this.uploadRevision(workspaceRootPath, pageSlug, config, existingShare, token, bundle, target.baseUrl);
    }

    // Create a fresh publication
    const form = new FormData();
    form.set('manifest', JSON.stringify(bundle.manifest));
    form.set('content', new Blob([bundle.content], { type: 'text/html' }), 'index.html');
    if (bundle.snapshotJson !== undefined) {
      form.set('snapshot', new Blob([bundle.snapshotJson], { type: 'application/json' }), 'snapshot.json');
    }
    if (options.password) form.set('password', options.password);

    const response = await this.request('POST', '/publications', { body: form });
    const dto = await this.parsePublication(response, 201);
    if (!dto.adminToken) {
      throw new PageShareError('PAGE_SHARE_REMOTE_ERROR', 'Create response did not include an admin token');
    }

    // Vault write MUST succeed before we acknowledge the publication locally;
    // otherwise delete the remote copy so it never becomes unmanageable.
    // The API base goes into the vault next to the token: later requests
    // carrying the token are sent only there (#71)
    const recordedBase = normalizeShareBaseUrl(this.apiBaseUrl) ?? this.apiBaseUrl;
    try {
      await this.tokenStore.set(workspaceId, config.id, dto.adminToken, recordedBase);
    } catch (err) {
      this.log(`Vault write failed after publication create; rolling back remote ${dto.id}`);
      try {
        await this.request('DELETE', `/publications/${encodeURIComponent(dto.id)}`, {
          adminToken: dto.adminToken,
        });
      } catch {
        // Best effort — the create is reported failed either way.
      }
      throw new PageShareError(
        'PAGE_SHARE_VAULT_ERROR',
        `Could not save the key for managing the public copy to secure storage: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const now = Date.now();
    const share: PageShareInfo = {
      publicationId: dto.id,
      url: dto.url,
      publishedRevision: dto.revision,
      publishedContentDigest: bundle.contentDigest,
      includesData: bundle.manifest.includesData,
      publishedAt: now,
      updatedAt: now,
      passwordProtected: dto.passwordProtected,
    };
    const updated = setPageShareState(workspaceRootPath, pageSlug, share);
    this.log(`Published page ${pageSlug} as ${dto.id}`);
    return updated;
  }

  /** Change or remove the viewer password (metadata-only; content untouched). */
  async setPassword(
    workspaceRootPath: string,
    workspaceId: string,
    pageSlug: string,
    password: string | null,
  ): Promise<PageConfig> {
    this.assertSharingEnabled();

    const config = this.requirePage(workspaceRootPath, pageSlug);
    const share = this.requireShare(config);
    const target = await this.existingTarget(workspaceId, config.id, share, { forUpload: true });
    const token = await this.requireToken(workspaceId, config.id);

    const form = new FormData();
    form.set('passwordAction', password === null ? 'clear' : 'set');
    if (password !== null) form.set('password', password);

    const response = await this.request('PUT', `/publications/${encodeURIComponent(share.publicationId)}`, {
      body: form,
      adminToken: token,
      baseUrl: target.baseUrl,
    });
    const dto = await this.parsePublication(response, 200);

    const updated = setPageShareState(workspaceRootPath, pageSlug, {
      ...share,
      passwordProtected: dto.passwordProtected,
      updatedAt: Date.now(),
      lastPublishError: undefined,
    });
    this.log(`Updated publication password for ${pageSlug} (${password === null ? 'cleared' : 'set'})`);
    return updated;
  }

  /**
   * Unpublish a page. Clears local state after remote 2xx or an idempotent
   * 404. When the vault token is missing, local state is still cleared but
   * the result carries a warning that the remote copy may remain.
   */
  async unpublish(
    workspaceRootPath: string,
    workspaceId: string,
    pageSlug: string,
  ): Promise<UnpublishResult> {
    const config = this.requirePage(workspaceRootPath, pageSlug);
    const share = this.requireShare(config);

    const token = await this.tokenStore.get(workspaceId, config.id);
    if (!token) {
      // Nothing we can do remotely without the capability; free the local page.
      const updated = setPageShareState(workspaceRootPath, pageSlug, undefined);
      this.log(`Unpublished ${pageSlug} locally only — admin token missing from vault`);
      return { config: updated, warning: 'remote-copy-may-remain' };
    }
    // The host that holds the publication (from the vault); throws, keeping
    // the record and token, when it is invalid or not an approved host
    const target = await this.existingTarget(workspaceId, config.id, share, { forUpload: false });

    const response = await this.request(
      'DELETE',
      `/publications/${encodeURIComponent(share.publicationId)}`,
      { adminToken: token, baseUrl: target.baseUrl },
    );
    // A 404 means "already gone" only from a host known to hold the page. A
    // pre-1.0.2 record whose link points elsewhere keeps its record and token.
    if (response.status === 404 && !target.trusted) {
      throw new PageShareError(
        'PAGE_SHARE_REMOTE_ERROR',
        `${shareHostOf(target.baseUrl)} doesn't know this page, but its link points to ${shareHostOf(share.url) ?? share.url}. The local record was kept so the public copy can still be removed.`,
      );
    }
    if (!response.ok && response.status !== 404) {
      throw new PageShareError(
        'PAGE_SHARE_REMOTE_ERROR',
        `Unpublish failed with status ${response.status}: ${await safeBodyExcerpt(response)}`,
      );
    }

    const updated = setPageShareState(workspaceRootPath, pageSlug, undefined);
    await this.tokenStore.delete(workspaceId, config.id);
    this.log(`Unpublished page ${pageSlug} (${share.publicationId})`);
    return { config: updated };
  }

  // --------------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------------

  private async uploadRevision(
    workspaceRootPath: string,
    pageSlug: string,
    config: PageConfig,
    share: PageShareInfo,
    token: string,
    bundle: ReturnType<typeof buildPageShareBundle>,
    baseUrl: string,
  ): Promise<PageConfig> {
    const form = new FormData();
    form.set('manifest', JSON.stringify(bundle.manifest));
    form.set('content', new Blob([bundle.content], { type: 'text/html' }), 'index.html');
    if (bundle.snapshotJson !== undefined) {
      form.set('snapshot', new Blob([bundle.snapshotJson], { type: 'application/json' }), 'snapshot.json');
    }

    let dto: WorkerPublicationResponse;
    try {
      const response = await this.request(
        'PUT',
        `/publications/${encodeURIComponent(share.publicationId)}`,
        { body: form, adminToken: token, baseUrl },
      );
      dto = await this.parsePublication(response, 200);
    } catch (err) {
      // Record the failure on the share pointer so the UI can surface it.
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      setPageShareState(workspaceRootPath, pageSlug, { ...share, lastPublishError: message });
      throw err;
    }

    const updated = setPageShareState(workspaceRootPath, pageSlug, {
      ...share,
      publishedRevision: dto.revision,
      publishedContentDigest: bundle.contentDigest,
      includesData: bundle.manifest.includesData,
      updatedAt: Date.now(),
      passwordProtected: dto.passwordProtected,
      lastPublishError: undefined,
    });
    this.log(`Republished page ${pageSlug} (${share.publicationId} → ${dto.revision})`);
    return updated;
  }

  private assertSharingEnabled(): void {
    try {
      this.sharingGate(this.apiBaseUrl);
    } catch (error) {
      // Keep the inner SHARING_* code: the renderer maps it to localized text
      const message = error instanceof SharingError
        ? error.message
        : `SHARING_DISABLED: ${error instanceof Error ? error.message : String(error)}`;
      throw new PageShareError('PAGE_SHARING_DISABLED', message);
    }
  }

  /**
   * Where requests about an existing publication go: the API base recorded at
   * publish time, or the built-in default for pages published before 1.0.2.
   * Never the currently configured destination, so the management token is
   * not sent to a host that never had the page (#71). The base comes from the
   * vault entry next to the token, and must be an approved host (built-in
   * default, current destination, or one the user confirmed). Uploads
   * (republish, password) additionally require it to still be the destination.
   */
  private async existingTarget(
    workspaceId: string,
    pageId: string,
    share: PageShareInfo,
    { forUpload }: { forUpload: boolean },
  ) {
    // Only the vault copy counts; page.json is agent-editable
    const recorded = (await this.tokenStore.getApiBaseUrl?.(workspaceId, pageId)) ?? undefined;
    const target = resolveExistingShareTarget(recorded, DEFAULT_PAGES_SHARE_API_BASE_URL, share.url, this.allowedHosts());
    if (!target.ok) {
      throw new PageShareError(
        'PAGE_SHARE_DESTINATION_INVALID',
        'The address this page was published to is not one Muskeg Hub recognises, so nothing was sent. The local record was kept.',
      );
    }
    const current = normalizeShareBaseUrl(this.apiBaseUrl);
    if (forUpload && target.baseUrl !== current) {
      throw new PageShareError(
        'PAGE_SHARE_DESTINATION_CHANGED',
        `This page was published to ${shareHostOf(target.baseUrl)}. Unpublish it, then publish it again to use ${shareHostOf(current) ?? this.apiBaseUrl}.`,
      );
    }
    return target;
  }

  private requirePage(workspaceRootPath: string, pageSlug: string): PageConfig {
    const config = loadPageConfig(workspaceRootPath, pageSlug);
    if (!config) throw new PageShareError('PAGE_NOT_FOUND', `Page not found: ${pageSlug}`);
    return config;
  }

  private requireShare(config: PageConfig): PageShareInfo {
    if (!config.share) {
      throw new PageShareError('PAGE_SHARE_NOT_PUBLISHED', `Page is not published: ${config.slug}`);
    }
    return config.share;
  }

  private async requireToken(workspaceId: string, pageId: string): Promise<string> {
    const token = await this.tokenStore.get(workspaceId, pageId);
    if (!token) {
      throw new PageShareError(
        'PAGE_SHARE_TOKEN_MISSING',
        'The key for managing this page\'s public copy is missing from secure storage. Unpublish the page, then publish it again.',
      );
    }
    return token;
  }

  private async request(
    method: 'POST' | 'PUT' | 'DELETE',
    path: string,
    options: { body?: FormData; adminToken?: string; baseUrl?: string } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (options.adminToken) headers['Authorization'] = `Bearer ${options.adminToken}`;
    try {
      return await this.fetchFn(`${options.baseUrl ?? this.apiBaseUrl}${path}`, {
        method,
        headers,
        body: options.body,
      });
    } catch (err) {
      throw new PageShareError(
        'PAGE_SHARE_REMOTE_ERROR',
        `Could not reach the publication service: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async parsePublication(response: Response, expectedStatus: number): Promise<WorkerPublicationResponse> {
    if (response.status !== expectedStatus) {
      throw new PageShareError(
        'PAGE_SHARE_REMOTE_ERROR',
        `Publication service returned ${response.status}: ${await safeBodyExcerpt(response)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new PageShareError('PAGE_SHARE_REMOTE_ERROR', 'Publication service returned invalid JSON');
    }
    const dto = parsed as Partial<WorkerPublicationResponse>;
    if (
      typeof dto.id !== 'string' ||
      typeof dto.url !== 'string' ||
      typeof dto.revision !== 'string' ||
      typeof dto.passwordProtected !== 'boolean'
    ) {
      throw new PageShareError('PAGE_SHARE_REMOTE_ERROR', 'Publication service response is missing fields');
    }
    return dto as WorkerPublicationResponse;
  }
}

async function safeBodyExcerpt(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, ERROR_BODY_MAX_CHARS);
  } catch {
    return '<unreadable body>';
  }
}

// ============================================================================
// Delete with best-effort unpublish (shared flow)
// ============================================================================

export interface DeletePageOutcome {
  /** True when the page was published and the remote copy may still exist */
  publicCopyMayRemain: boolean;
}

/**
 * Delete a page, unpublishing it first when it has a share pointer.
 *
 * The single implementation behind BOTH the `pages:delete` RPC and the
 * `delete_page` session tool — keep it that way so the two paths cannot
 * drift (unpublish-before-delete is a policy, not a handler detail).
 * By default (user-initiated delete in the UI) unpublish failures are logged
 * and folded into `publicCopyMayRemain`, never blocking the local delete.
 * With `keepPageIfUnpublishFails` (the agent's `delete_page`, #71) a failed
 * or refused unpublish throws `PAGE_PUBLIC_COPY_STILL_ONLINE` and nothing is
 * deleted, so the page and its vault token stay as the handle for removing
 * the public copy. A missing vault token still deletes: there is no handle to
 * keep. After a successful delete the page also leaves its group
 * (pages/groups.json).
 */
export async function deletePageWithUnpublish(
  workspaceRootPath: string,
  workspaceId: string,
  pageSlug: string,
  options?: { log?: (message: string) => void; keepPageIfUnpublishFails?: boolean },
): Promise<DeletePageOutcome> {
  let publicCopyMayRemain = false;
  const wasShared = Boolean(loadPageConfig(workspaceRootPath, pageSlug)?.share);
  if (wasShared) {
    try {
      const publisher = new PagePublisher({
        tokenStore: createCredentialPagePublishTokenStore(),
        log: options?.log,
      });
      const result = await publisher.unpublish(workspaceRootPath, workspaceId, pageSlug);
      publicCopyMayRemain = result.warning === 'remote-copy-may-remain';
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      options?.log?.(`Unpublish before delete failed for ${pageSlug}: ${reason}`);
      if (options?.keepPageIfUnpublishFails) {
        throw new Error(
          `PAGE_PUBLIC_COPY_STILL_ONLINE: The page "${pageSlug}" is published and its public copy could not be removed ` +
          `(${reason.replace(/^PAGE_[A-Z0-9_]+:\s*/, '')}). Nothing was deleted. The public copy is still online: ` +
          'ask the user to unpublish it from the page\'s Share dialog first, or retry delete_page later.',
        );
      }
      publicCopyMayRemain = true;
    }
  }
  try {
    deletePage(workspaceRootPath, pageSlug);
  } catch (error) {
    // The unpublish (if any) already happened by now — a bare fs error would
    // misreport that state and send the user retrying the remote half too.
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      wasShared
        ? `The page was unpublished, but deleting the local folder failed: ${detail}`
        : `Deleting the local page folder failed: ${detail}`,
    );
  }
  // Take the page out of its group. Best effort: every reader ignores ids of
  // pages that no longer exist, so a failed prune leaves nothing visible.
  try {
    pruneWorkspacePageGroups(workspaceRootPath);
  } catch (error) {
    options?.log?.(
      `Pruning page groups after deleting ${pageSlug} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { publicCopyMayRemain };
}
