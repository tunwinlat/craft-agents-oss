import { getCredentialManager } from '../credentials/manager.ts';
import { getLlmConnection, getLlmConnections, loadStoredConfig } from '../config/storage.ts';
import type { LlmConnection } from '../config/llm-connections.ts';
import { editImage, generateImage, generateVideo, inferMediaApiStyle, type MediaEndpoint } from './client.ts';
import { MediaStore } from './store.ts';
import {
  MEDIA_ROLE_LABELS, type MediaApiConfig, type MediaAsset, type MediaModelDefinition, type MediaProgress, type MediaRole,
} from './types.ts';

/**
 * Media generation for a session. The session's own connection is used when it has a model for
 * the role; otherwise the configured default media provider; otherwise any connection that has one.
 */

export interface MediaTaskContext {
  /** The session's connection slug (undefined = workspace/app default). */
  sessionConnection?: string;
  /** Session data folder; results go to `<data>/media`. */
  dataFolderPath: string;
  /** Working directory, for resolving relative image paths. */
  workingDirectory?: string;
  onProgress?: MediaProgress;
  signal?: AbortSignal;
}

export interface MediaToolResult {
  asset: MediaAsset;
  model: MediaModelDefinition;
  connection: { slug: string; name: string };
}

export function mediaApiFor(connection: LlmConnection): MediaApiConfig {
  return connection.mediaApi ?? { style: inferMediaApiStyle(connection.baseUrl) };
}

export function connectionsWithMedia(): LlmConnection[] {
  return getLlmConnections().filter(c => (c.mediaModels?.length ?? 0) > 0);
}

/** Whether any connection has a media model (media tools are offered only then). */
export function hasMediaModels(): boolean {
  try { return connectionsWithMedia().length > 0; } catch { return false; }
}

function defaultConnectionSlug(): string | undefined {
  try { return loadStoredConfig()?.defaultLlmConnection; } catch { return undefined; }
}

export function resolveMediaConnection(role: MediaRole, sessionConnection?: string, requestedModel?: string): {
  connection: LlmConnection; model: MediaModelDefinition;
} {
  const candidates: LlmConnection[] = [];
  const push = (c: LlmConnection | null | undefined) => { if (c && !candidates.some(x => x.slug === c.slug)) candidates.push(c); };
  push(getLlmConnection(sessionConnection ?? defaultConnectionSlug() ?? ''));
  try { push(getLlmConnection(loadStoredConfig()?.defaultMediaConnection ?? '')); } catch { /* none */ }
  for (const c of connectionsWithMedia()) push(c);

  for (const connection of candidates) {
    const models = (connection.mediaModels ?? []).filter(m => m.role === role);
    if (models.length === 0) continue;
    if (requestedModel) {
      const match = models.find(m => m.id === requestedModel);
      if (match) return { connection, model: match };
      continue;
    }
    return { connection, model: models[0]! };
  }
  if (requestedModel) {
    throw new Error(`No connection has "${requestedModel}" as a ${MEDIA_ROLE_LABELS[role]} model. Use list_media_models to see what is available.`);
  }
  throw new Error(`No ${MEDIA_ROLE_LABELS[role]} model is set up. Add one in Settings → AI → (connection) → Media models.`);
}

async function endpointFor(connection: LlmConnection): Promise<MediaEndpoint> {
  if (!connection.baseUrl) throw new Error(`Connection "${connection.name}" has no base URL for media requests.`);
  const apiKey = await getCredentialManager().getLlmApiKey(connection.slug);
  if (!apiKey) throw new Error(`Connection "${connection.name}" has no API key.`);
  return { baseUrl: connection.baseUrl, apiKey, api: mediaApiFor(connection) };
}

export interface ImageRequest { prompt: string; model?: string; options?: Record<string, unknown> }
export interface EditRequest extends ImageRequest { image?: string }
export interface VideoRequest extends ImageRequest { image?: string }

export async function runGenerateImage(ctx: MediaTaskContext, req: ImageRequest): Promise<MediaToolResult> {
  const { connection, model } = resolveMediaConnection('image', ctx.sessionConnection, req.model);
  const output = await generateImage(await endpointFor(connection), model, req, ctx.signal);
  const asset = new MediaStore(ctx.dataFolderPath).save(output, { model: model.id, connection: connection.slug, prompt: req.prompt });
  return { asset, model, connection: { slug: connection.slug, name: connection.name } };
}

export async function runEditImage(ctx: MediaTaskContext, req: EditRequest): Promise<MediaToolResult> {
  const store = new MediaStore(ctx.dataFolderPath);
  const { image, path } = store.readImage(req.image, ctx.workingDirectory);
  const { connection, model } = resolveMediaConnection('image-edit', ctx.sessionConnection, req.model);
  const output = await editImage(await endpointFor(connection), model, req, image, ctx.signal);
  const asset = store.save(output, { model: model.id, connection: connection.slug, prompt: req.prompt, source: path });
  return { asset, model, connection: { slug: connection.slug, name: connection.name } };
}

export async function runGenerateVideo(ctx: MediaTaskContext, req: VideoRequest): Promise<MediaToolResult> {
  const store = new MediaStore(ctx.dataFolderPath);
  const source = req.image ? store.readImage(req.image, ctx.workingDirectory) : undefined;
  const role: MediaRole = source ? 'image-to-video' : 'text-to-video';
  const { connection, model } = resolveMediaConnection(role, ctx.sessionConnection, req.model);
  const output = await generateVideo(await endpointFor(connection), model, req, source?.image, ctx.onProgress, ctx.signal);
  const asset = store.save(output, {
    model: model.id, connection: connection.slug, prompt: req.prompt, ...(source && { source: source.path }),
  });
  return { asset, model, connection: { slug: connection.slug, name: connection.name } };
}

/** Text for list_media_models: every connection's media models by role, marking the session's. */
export function describeMediaModels(sessionConnection?: string, dataFolderPath?: string): string {
  const own = sessionConnection ?? defaultConnectionSlug();
  const connections = connectionsWithMedia();
  if (connections.length === 0) {
    return 'No media models are set up. The user can add them in Settings → AI → (a connection) → Media models.';
  }
  const lines: string[] = [];
  for (const c of connections) {
    lines.push(`${c.name} (${c.slug})${c.slug === own ? ' — this session\'s connection, used first' : ''}:`);
    for (const role of Object.keys(MEDIA_ROLE_LABELS) as MediaRole[]) {
      const models = (c.mediaModels ?? []).filter(m => m.role === role);
      if (models.length) lines.push(`  ${MEDIA_ROLE_LABELS[role]}: ${models.map(m => m.name ? `${m.id} (${m.name})` : m.id).join(', ')}`);
    }
  }
  if (dataFolderPath) {
    const recent = new MediaStore(dataFolderPath).list().slice(-5);
    if (recent.length) {
      lines.push('', 'Recent media in this session (newest last):');
      for (const a of recent) lines.push(`  ${a.kind}: ${a.path} — "${a.prompt.slice(0, 80)}" (${a.model})`);
    }
  }
  return lines.join('\n');
}
