/**
 * NativeCodexAgent — Craft session backend on the signed-in native Codex runtime.
 *
 * One long-lived `codex app-server` per Craft session runs in the session's real working
 * directory. Craft's session tools and source tools are offered to Codex as dynamic tools and
 * executed here (same permission pipeline as Pi). Permission modes map to Codex sandboxes:
 *   Explore   → read-only sandbox; writes only to the session plans/data folders (via approval)
 *   Ask/Guarded → workspace-write sandbox; escalations go through Craft's permission prompt
 *   Execute   → danger-full-access, never asks (yolo)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent } from '@craft-agent/core/types';
import {
  SESSION_TOOL_REGISTRY,
  type ToolResult as SessionToolResult,
} from '@craft-agent/session-tools-core';
import type { Workspace } from '../config/storage.ts';
import { getRtkEnabled, getRtkExcludeCommands } from '../config/storage.ts';
import { formatPreferencesForPrompt, getCoAuthorPreference } from '../config/preferences.ts';
import { loadProjectById, getProjectAssetsPath, listProjectAssets, getProjectMemoryPath, loadProjectMemory } from '../projects/storage.ts';
import type { ProjectPromptContext } from '../projects/types.ts';
import { getSystemPrompt } from '../prompts/system.ts';
import { getSessionDataPath, getSessionPath, getSessionPlansPath } from '../sessions/storage.ts';
import { saveBinaryResponse } from '../utils/binary-detection.ts';
import type { FileAttachment } from '../utils/files.ts';
import { extractWorkspaceSlug } from '../utils/workspace.ts';
import { EventQueue } from './backend/event-queue.ts';
import type { CodexAppServerClient } from './backend/codex/app-server-client.ts';
import { CodexRpcError } from './backend/codex/app-server-client.ts';
import { CRAFT_CALL_TOOL, CodexTurnEventMapper, fromCodexToolName, toCodexToolName, tokenTotals, type CodexTokenTotals } from './backend/codex/event-mapper.ts';
import { NATIVE_CODEX_MODEL_PREFIX, startCodexSessionClient } from './backend/codex/session-client.ts';
import { getNativeCodexHost } from './backend/codex/session-runtime.ts';
import { getSessionToolProxyDefs, SESSION_TOOL_NAMES } from './backend/pi/session-tool-defs.ts';
import { AbortReason, type BackendConfig, type ChatOptions, type SdkMcpServerConfig } from './backend/types.ts';
import { BaseAgent } from './base-agent.ts';
import { executeBrowserToolCommand } from './browser-tool-runtime.ts';
import { createClaudeContext, type SessionToolContext } from './claude-context.ts';
import { applyGuardedModeCheck, needsGuardedModeCheck } from './core/guarded-mode.ts';
import type { PermissionRemember } from './core/permission-remember.ts';
import { runPreToolUseChecks, type PreToolUseInput } from './core/pre-tool-use.ts';
import { getRtkPath } from './core/rtk-detector.ts';
import type { RtkContext } from './core/rtk-rewrite.ts';
import { LLM_QUERY_TIMEOUT_MS, type LLMQueryRequest, type LLMQueryResult } from './llm-tool.ts';
import type { PermissionMode } from './mode-manager.ts';
import { mapBrowserToolErrorCode } from './pi-agent.ts';
import {
  getSessionScopedToolCallbacks,
  mergeSessionScopedToolCallbacks,
  setLastPlanFilePath,
  unregisterSessionScopedToolCallbacks,
} from './session-scoped-tools.ts';
import { attachSessionSelfManagementBindings } from './session-self-management-bindings.ts';
import type { ThinkingLevel } from './thinking-levels.ts';

export {
  isNativeCodexRuntimeConfigured, setNativeCodexHost, getNativeCodexHost, type NativeCodexHost,
} from './backend/codex/session-runtime.ts';

// Craft stores an opaque SDK ID in a shared field; a bare UUID has no provider provenance.
const SDK_ID_PREFIX = 'codex:';
const THREAD_ID = /^[a-f0-9-]{36}$/;
const SIDECAR = 'codex-thread.json';
const AUTO_MODEL = `${NATIVE_CODEX_MODEL_PREFIX}auto`;
const MAX_LISTED_TOOL_SCHEMA = 2_000;

type Json = Record<string, unknown>;

function object(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}

interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }

interface ActiveTurn {
  events: EventQueue;
  mapper: CodexTurnEventMapper;
  turnId?: string;
  early: Array<{ method: string; params: unknown }>;
  stopped: boolean;
  settled: boolean;
  /** /compact: adopt the next turn Codex starts on this thread. */
  acceptAnyTurn?: boolean;
  resolve: () => void;
}

interface PendingPermission {
  resolve: (allowed: boolean) => void;
  remember?: PermissionRemember;
}

type Authorization = { ok: true; input: Record<string, unknown> } | { ok: false; reason: string };

/** Craft thinking level → Codex reasoning effort. */
export function codexEffort(level: ThinkingLevel): string {
  return level === 'off' ? 'low' : level;
}

/** Craft permission mode → Codex sandbox and approval policy (per turn). */
export function codexPolicy(mode: PermissionMode, roots: { plans?: string; data?: string }): {
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  sandboxPolicy: Json;
  approvalPolicy: 'on-request' | 'never';
} {
  if (mode === 'allow-all') {
    return { sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' };
  }
  if (mode === 'safe') {
    return { sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'on-request' };
  }
  const writableRoots = [roots.plans, roots.data].filter((r): r is string => !!r);
  return {
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots, networkAccess: false },
    approvalPolicy: 'on-request',
  };
}

export class NativeCodexAgent extends BaseAgent {
  protected backendName = 'Native Codex';
  protected override _supportsBranching = true;

  private threadId: string | null;
  /** Thread ID currently loaded in `client` (resume/start already done). */
  private loadedThreadId: string | null = null;
  private registeredTools: Set<string> | null = null;
  private client?: CodexAppServerClient;
  private clientStarting?: Promise<CodexAppServerClient>;
  private active?: ActiveTurn;
  private destroyed = false;
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  /** fileChange item id → paths, captured from notifications for approval checks. */
  private readonly fileChangePaths = new Map<string, string[]>();
  private sessionToolContext: SessionToolContext | null = null;
  private lastTotals?: CodexTokenTotals;
  private permissionCounter = 0;

  constructor(config: BackendConfig) {
    super(config, config.model ?? AUTO_MODEL);
    this.threadId = this.parseSdkId(config.session?.sdkSessionId);
    if (!config.isHeadless) this.startConfigWatcher();
  }

  // ============================================================
  // Identity / history
  // ============================================================

  private parseSdkId(id?: string | null): string | null {
    if (!id?.startsWith(SDK_ID_PREFIX)) return null;
    const thread = id.slice(SDK_ID_PREFIX.length);
    return THREAD_ID.test(thread) ? thread : null;
  }

  override getSessionId(): string | null {
    return this.threadId ? `${SDK_ID_PREFIX}${this.threadId}` : null;
  }

  override setSessionId(sessionId: string | null): void {
    this.forceAbort(AbortReason.UserStop);
    this.threadId = this.parseSdkId(sessionId);
    this.loadedThreadId = null;
    this.registeredTools = null;
  }

  override setWorkspace(workspace: Workspace): void {
    this.setSessionId(null);
    this.closeClient();
    super.setWorkspace(workspace);
  }

  override updateWorkingDirectory(path: string): void {
    super.updateWorkingDirectory(path);
    // The app-server's cwd follows the session; turns also pass cwd explicitly.
  }

  override clearHistory(): void {
    this.setSessionId(null);
    this.config.onSdkSessionIdCleared?.();
    super.clearHistory();
  }

  private persistThread(threadId: string): void {
    if (this.threadId === threadId && this.getSessionId() === this.config.session?.sdkSessionId) return;
    this.threadId = threadId;
    this.config.onSdkSessionIdUpdate?.(`${SDK_ID_PREFIX}${threadId}`);
  }

  private sidecarPath(sessionPath = this.getSessionStoragePath()): string | undefined {
    return sessionPath ? join(sessionPath, SIDECAR) : undefined;
  }

  private loadRegisteredTools(threadId: string, sessionPath?: string): Set<string> | null {
    const path = this.sidecarPath(sessionPath);
    if (!path || !existsSync(path)) return null;
    try {
      const data = object(JSON.parse(readFileSync(path, 'utf8')));
      if (data?.threadId !== threadId || !Array.isArray(data.tools)) return null;
      return new Set(data.tools.filter((t): t is string => typeof t === 'string'));
    } catch {
      return null;
    }
  }

  private saveRegisteredTools(threadId: string, tools: Set<string>): void {
    const path = this.sidecarPath();
    if (!path) return;
    try {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, JSON.stringify({ threadId, tools: [...tools] }, null, 2), { mode: 0o600 });
    } catch (error) {
      this.debug(`Could not persist Codex tool registry: ${error instanceof Error ? error.message : error}`);
    }
  }

  // ============================================================
  // App-server lifecycle
  // ============================================================

  private runCwd(): string {
    const candidates = [this.workingDirectory, this.config.session?.sdkCwd, this.getSessionStoragePath(), this.config.workspace.rootPath];
    for (const dir of candidates) if (dir && existsSync(dir)) return dir;
    return tmpdir();
  }

  private async ensureClient(): Promise<CodexAppServerClient> {
    if (this.client && !this.client.isClosed) return this.client;
    if (this.clientStarting) return this.clientStarting;
    const host = getNativeCodexHost();
    if (!host) throw new Error('Native Codex runtime is not configured on this host.');
    this.clientStarting = (async () => {
      const client = await startCodexSessionClient(host, this.runCwd(), (method, params) => this.handleServerRequest(method, params));
      client.onNotification((method, params) => this.onNotification(method, params));
      client.onClose(() => {
        if (this.client !== client) return;
        this.client = undefined;
        this.loadedThreadId = null;
        const active = this.active;
        if (active && !active.settled) {
          if (!active.stopped) active.events.enqueue({ type: 'error', message: 'The Codex runtime stopped unexpectedly.' });
          this.settle(active);
        }
      });
      this.client = client;
      return client;
    })();
    try {
      return await this.clientStarting;
    } finally {
      this.clientStarting = undefined;
    }
  }

  private closeClient(): void {
    const client = this.client;
    this.client = undefined;
    this.loadedThreadId = null;
    client?.close();
  }

  // ============================================================
  // Prompt + tools
  // ============================================================

  private resolveProjectContext(): ProjectPromptContext | null {
    const projectId = this.config.session?.projectId;
    if (!projectId) return null;
    try {
      const root = this.config.workspace.rootPath;
      const project = loadProjectById(root, projectId);
      if (!project) return null;
      const slug = project.config.slug;
      return {
        name: project.config.name,
        description: project.config.description,
        details: project.config.details,
        assetsPath: getProjectAssetsPath(root, slug),
        assets: listProjectAssets(root, slug).map(a => ({ filename: a.filename, mimeType: a.mimeType, sizeBytes: a.sizeBytes })),
        memoryPath: getProjectMemoryPath(root, slug),
        memoryContent: loadProjectMemory(root, slug) ?? undefined,
      };
    } catch {
      return null;
    }
  }

  private buildDeveloperInstructions(): string {
    const systemPrompt = getSystemPrompt(
      formatPreferencesForPrompt(),
      this.config.debugMode,
      this.config.workspace.rootPath,
      this.config.session?.workingDirectory,
      this.config.systemPromptPreset,
      'Codex', // backendName
      getCoAuthorPreference(),
      this.resolveProjectContext() ?? undefined,
      this._agentProfile,
    );
    const codexNotes = [
      '<codex_runtime>',
      'You are running as the native Codex runtime inside Craft Agents. Use your own shell and apply_patch tools for files and commands.',
      'Craft tools are provided as function tools. Craft names `mcp__<server>__<tool>` appear to you as `craft__<server>__<tool>`',
      '(session tools: craft__session__*, sources: craft__<source>__*). When Craft instructions mention mcp__x__y, call craft__x__y.',
      `If a Craft tool you need is not in your tool list, call \`${CRAFT_CALL_TOOL}\` with {"tool": "<exact name>", "arguments": {...}}.`,
      'Craft tools accept optional `_displayName` (2-4 words) and `_intent` (one sentence) fields for the UI; include them.',
      'To delegate or parallelize work, use your built-in sub-agents: they run inside this Craft session and the user sees their work nested in it.',
      'Use craft__session__spawn_session only when the user explicitly asks for a separate Craft session.',
      '</codex_runtime>',
    ].join('\n');
    return [systemPrompt, ...this.promptBuilder.buildStableContextParts(), codexNotes].filter(Boolean).join('\n\n');
  }

  private availableTools(): ToolDef[] {
    const sessionDefs = getSessionToolProxyDefs({
      profile: this._agentProfile,
      hasEnabledSources: this.sourceManager.getIntendedSlugs().size > 0,
      hasProject: !!this.config.session?.projectId,
    });
    if (this.config.miniModel) {
      const callLlm = sessionDefs.find(d => d.name === 'mcp__session__call_llm');
      if (callLlm) callLlm.description += `\n\nDefault fast model for this session: ${this.config.miniModel}.`;
    }
    return [...sessionDefs, ...(this.config.mcpPool?.getProxyToolDefs() ?? [])];
  }

  private dynamicToolSpecs(tools: ToolDef[]): Json[] {
    return [
      ...tools.filter(t => /^[A-Za-z0-9_-]{1,64}$/.test(toCodexToolName(t.name))).map(t => ({
        type: 'function', name: toCodexToolName(t.name), description: t.description.slice(0, 4_000), inputSchema: t.inputSchema,
      })),
      {
        type: 'function',
        name: CRAFT_CALL_TOOL,
        description: 'Call a Craft tool by exact name when it is not in your function list (for example a source enabled after this conversation started).',
        inputSchema: {
          type: 'object',
          properties: {
            tool: { type: 'string', description: 'Exact Craft tool name, e.g. craft__linear__list_issues' },
            arguments: { type: 'object', description: 'Arguments for that tool', additionalProperties: true },
          },
          required: ['tool', 'arguments'],
        },
      },
    ];
  }

  /** Tools Codex cannot see natively in this thread; listed per turn for craft_call_tool. */
  private unregisteredToolsContext(tools: ToolDef[]): string | null {
    const registered = this.registeredTools;
    const missing = tools.filter(t => !registered?.has(toCodexToolName(t.name)));
    if (missing.length === 0) return null;
    const lines = missing.slice(0, 80).map(t => {
      const schema = JSON.stringify(t.inputSchema);
      return `- ${toCodexToolName(t.name)}: ${t.description.split('\n')[0]?.slice(0, 300) ?? ''}\n  input schema: ${schema.length > MAX_LISTED_TOOL_SCHEMA ? `${schema.slice(0, MAX_LISTED_TOOL_SCHEMA)}…` : schema}`;
    });
    return [
      '<craft_additional_tools>',
      `These Craft tools are available but not in your function list. Call them via \`${CRAFT_CALL_TOOL}\` with {"tool": "<name>", "arguments": {...}}.`,
      ...lines,
      '</craft_additional_tools>',
    ].join('\n');
  }

  private policy(): ReturnType<typeof codexPolicy> {
    const root = this.config.workspace.rootPath;
    return codexPolicy(this.permissionManager.getPermissionMode(), {
      plans: getSessionPlansPath(root, this._sessionId),
      data: getSessionDataPath(root, this._sessionId),
    });
  }

  private modelSlug(model = this._model): string | undefined {
    if (!model.startsWith(NATIVE_CODEX_MODEL_PREFIX) || model === AUTO_MODEL) return undefined;
    return model.slice(NATIVE_CODEX_MODEL_PREFIX.length);
  }

  // ============================================================
  // Threads
  // ============================================================

  private async ensureThread(client: CodexAppServerClient): Promise<{ threadId: string; recovered: boolean }> {
    if (this.threadId && this.loadedThreadId === this.threadId) return { threadId: this.threadId, recovered: false };
    const policy = this.policy();
    const cwd = this.runCwd();
    const developerInstructions = this.buildDeveloperInstructions();
    const common = { cwd, approvalPolicy: policy.approvalPolicy, sandbox: policy.sandbox, developerInstructions };

    // Branch: fork the parent's thread at the branch point.
    const parent = this.parseSdkId(this.config.session?.branchFromSdkSessionId);
    if (!this.threadId && parent) {
      const lastTurnId = this.config.session?.branchFromSdkTurnId;
      const result = object(await client.request('thread/fork', {
        ...common, threadId: parent, ...(lastTurnId && { lastTurnId }), excludeTurns: true,
      }, 60_000));
      const threadId = object(result?.thread)?.id;
      if (typeof threadId !== 'string' || !THREAD_ID.test(threadId)) throw new Error('Codex did not return a forked thread.');
      this.registeredTools = this.loadRegisteredTools(parent, this.config.session?.branchFromSessionPath) ?? new Set();
      this.saveRegisteredTools(threadId, this.registeredTools);
      this.loadedThreadId = threadId;
      this.persistThread(threadId);
      return { threadId, recovered: false };
    }

    if (this.threadId) {
      try {
        await client.request('thread/resume', { ...common, threadId: this.threadId, excludeTurns: true }, 60_000);
        this.registeredTools ??= this.loadRegisteredTools(this.threadId);
        this.loadedThreadId = this.threadId;
        return { threadId: this.threadId, recovered: false };
      } catch (error) {
        this.debug(`Codex thread resume failed, starting a new thread: ${error instanceof Error ? error.message : error}`);
        this.threadId = null;
        this.config.onSdkSessionIdCleared?.();
      }
    }

    const tools = this.availableTools();
    const specs = this.dynamicToolSpecs(tools);
    const result = object(await client.request('thread/start', {
      ...common,
      ...(this.modelSlug() && { model: this.modelSlug() }),
      ephemeral: false,
      dynamicTools: specs,
    }, 60_000));
    const threadId = object(result?.thread)?.id;
    if (typeof threadId !== 'string' || !THREAD_ID.test(threadId)) throw new Error('Codex did not return a thread.');
    this.registeredTools = new Set(specs.map(s => String(s.name)));
    this.saveRegisteredTools(threadId, this.registeredTools);
    this.loadedThreadId = threadId;
    const recovered = this.config.session?.sdkSessionId?.startsWith(SDK_ID_PREFIX) === true;
    return { threadId, recovered };
  }

  override async ensureBranchReady(): Promise<void> {
    if (!this.config.session?.branchFromMessageId || this.threadId) return;
    if (!this.parseSdkId(this.config.session.branchFromSdkSessionId)) {
      throw new Error('Codex branch preflight failed: the parent session has no Codex thread yet.');
    }
    const client = await this.ensureClient();
    await this.ensureThread(client);
  }

  // ============================================================
  // Chat
  // ============================================================

  protected async *chatImpl(message: string, attachments?: FileAttachment[], options?: ChatOptions): AsyncGenerator<AgentEvent> {
    if (this.destroyed) {
      yield { type: 'error', message: 'Native Codex agent is closed.' };
      yield { type: 'complete' };
      return;
    }
    if (this.active && !this.active.settled) {
      yield { type: 'error', message: 'Native Codex already has a turn in progress.' };
      yield { type: 'complete' };
      return;
    }

    const sessionId = this.config.session?.id;
    if (sessionId) {
      mergeSessionScopedToolCallbacks(sessionId, {
        onPlanSubmitted: planPath => this.onPlanSubmitted?.(planPath),
        onAuthRequest: request => this.onAuthRequest?.(request),
        queryFn: request => this.queryLlm(request),
      });
    }
    this.emitAutomationEvent('UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: message });

    let done!: () => void;
    const finished = new Promise<void>(resolve => { done = resolve; });
    const active: ActiveTurn = {
      events: new EventQueue(), mapper: new CodexTurnEventMapper(''), early: [], stopped: false, settled: false,
      resolve: done,
    };
    this.active = active;

    void this.runTurn(active, message, attachments, options).catch(error => {
      if (!active.settled) {
        if (!active.stopped) active.events.enqueue({ type: 'error', message: this.describeError(error) });
        this.settle(active);
      }
    });

    try {
      yield* active.events.drain();
    } finally {
      if (!active.settled) {
        active.stopped = true;
        this.interruptTurn(active);
      }
      await Promise.race([finished, new Promise(resolve => setTimeout(resolve, 100))]);
    }
  }

  private describeError(error: unknown): string {
    if (error instanceof CodexRpcError) {
      const detail = error.serverMessage?.trim();
      if (detail && /sign.?in|log.?in|auth|unauthori[sz]ed|401/i.test(detail)) {
        return `Native Codex is not signed in or its sign-in expired. Sign in again from the Codex connection page. (${detail.slice(0, 300)})`;
      }
      return detail ? `Codex: ${detail.slice(0, 1_000)}` : error.message;
    }
    return error instanceof Error ? error.message : String(error);
  }

  private async runTurn(active: ActiveTurn, messageParam: string, attachments?: FileAttachment[], options?: ChatOptions): Promise<void> {
    const client = await this.ensureClient();
    if (active.stopped) return this.settle(active);

    // /compact → Codex's own compaction.
    if (/^\/compact\b/i.test(messageParam.trim())) {
      if (!this.threadId) {
        active.events.enqueue({ type: 'info', message: 'Nothing to compact yet.' });
        return this.settle(active);
      }
      await this.ensureThread(client);
      await client.request('thread/compact/start', { threadId: this.threadId });
      this.prerequisiteManager.resetReadState();
      active.events.enqueue({ type: 'info', message: 'Compacting the Codex conversation…', compactionTrigger: 'manual' });
      active.mapper = new CodexTurnEventMapper(this.threadId);
      active.turnId = undefined;
      // Completion arrives as turn/completed on the thread; accept the first turn we see.
      active.early = [];
      active.acceptAnyTurn = true;
      return;
    }

    let message = messageParam;
    const { threadId, recovered } = await this.ensureThread(client);
    if (recovered) {
      const recoveryContext = this.buildRecoveryContext();
      if (recoveryContext) message = recoveryContext + message;
    }
    if (active.stopped) return this.settle(active);
    active.mapper = new CodexTurnEventMapper(threadId);
    active.mapper.setStartTotals(this.lastTotals);

    // Per-turn context (volatile parts, sources, attachments, late tools) rides the user text.
    const sourceContext = this.sourceManager.formatSourceState({ activeOnly: this._agentProfile === 'coding' });
    const root = this.config.workspace.rootPath;
    const volatileParts = this.promptBuilder.buildVolatileContextParts(
      { plansFolderPath: getSessionPlansPath(root, this._sessionId) },
      sourceContext,
    );
    const toolsContext = this.unregisteredToolsContext(this.availableTools());
    const attachmentParts: string[] = [];
    const images: Json[] = [];
    for (const att of attachments ?? []) {
      const storedPath = att.storedPath || att.path;
      if (att.mimeType?.startsWith('image/')) {
        let imagePath = storedPath && existsSync(storedPath) ? storedPath : undefined;
        if (!imagePath && att.base64) {
          const dir = getSessionDataPath(root, this._sessionId);
          mkdirSync(dir, { recursive: true });
          imagePath = join(dir, `codex-image-${Date.now()}-${images.length}.${att.mimeType.split('/')[1] ?? 'png'}`);
          writeFileSync(imagePath, Buffer.from(att.base64, 'base64'));
        }
        if (imagePath) images.push({ type: 'localImage', path: imagePath });
        if (storedPath) attachmentParts.push(`[Attached image: ${att.name}]\n[Stored at: ${storedPath}]`);
      } else if (storedPath) {
        let info = `[Attached file: ${att.name}]\n[Stored at: ${storedPath}]`;
        if (att.markdownPath) info += `\n[Markdown version: ${att.markdownPath}]`;
        attachmentParts.push(info);
      }
    }
    const text = [...volatileParts, toolsContext, ...attachmentParts, message].filter(Boolean).join('\n\n');

    const policy = this.policy();
    const effort = codexEffort(options?.thinkingOverride ?? this._thinkingLevel);
    const result = object(await client.request('turn/start', {
      threadId,
      input: [{ type: 'text', text, text_elements: [] }, ...images],
      cwd: this.runCwd(),
      approvalPolicy: policy.approvalPolicy,
      sandboxPolicy: policy.sandboxPolicy,
      effort,
      ...(this.modelSlug() && { model: this.modelSlug() }),
    }, 60_000));
    const turnId = object(result?.turn)?.id;
    if (typeof turnId !== 'string') throw new Error('Codex did not start the turn.');
    active.turnId = turnId;
    active.mapper.setTurnId(turnId);
    this.persistThread(threadId);
    const early = active.early;
    active.early = [];
    for (const event of early) this.deliver(active, event.method, event.params);
    if (active.stopped) this.interruptTurn(active);
  }

  private onNotification(method: string, params: unknown): void {
    const p = object(params);
    // Track file-change paths for approval checks and shell reads for source/skill prerequisites.
    const item = object(p?.item);
    if (method === 'item/started' && item?.type === 'fileChange' && typeof item.id === 'string') {
      const paths = (Array.isArray(item.changes) ? item.changes : [])
        .map(c => object(c)?.path).filter((x): x is string => typeof x === 'string');
      this.fileChangePaths.set(item.id, paths);
    }
    if (method === 'item/completed' && item?.type === 'fileChange' && typeof item.id === 'string') {
      this.fileChangePaths.delete(item.id);
    }
    if (method === 'item/started' && item?.type === 'commandExecution') this.trackCommandReads(item);
    if (method === 'thread/tokenUsage/updated' && p?.threadId === this.threadId) {
      const totals = tokenTotals(object(p?.tokenUsage)?.total);
      if (totals) this.lastTotals = totals;
    }
    if (method === 'item/completed' && item?.type === 'contextCompaction') this.prerequisiteManager.resetReadState();

    const active = this.active;
    if (!active || active.settled) return;
    if (!active.turnId) {
      const acceptAny = active.acceptAnyTurn;
      const turn = object(p?.turn);
      if (acceptAny && method === 'turn/started' && p?.threadId === this.threadId && typeof turn?.id === 'string') {
        active.turnId = turn.id;
        active.mapper.setTurnId(turn.id);
      } else {
        if (active.early.length < 512) active.early.push({ method, params });
        return;
      }
    }
    this.deliver(active, method, params);
  }

  private deliver(active: ActiveTurn, method: string, params: unknown): void {
    for (const event of active.mapper.map(method, params)) {
      if (event.type === 'tool_result' || event.type === 'tool_start') {
        this.emitAutomationEvent(event.type === 'tool_start' ? 'PreToolUse' : 'PostToolUse', {
          hook_event_name: event.type === 'tool_start' ? 'PreToolUse' : 'PostToolUse',
          tool_name: event.type === 'tool_start' ? event.toolName : (event.toolName ?? ''),
          tool_input: event.type === 'tool_start' ? event.input : {},
        } as never);
      }
      if (!active.stopped || event.type === 'tool_result') active.events.enqueue(event);
    }
    const outcome = active.mapper.outcome;
    if (outcome) {
      if (outcome.status === 'failed' && !active.stopped) {
        active.events.enqueue({ type: 'error', message: `Codex: ${outcome.message}` });
      }
      this.settle(active);
    }
  }

  private trackCommandReads(item: Json): void {
    const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
    for (const raw of actions) {
      const action = object(raw);
      if (action?.type === 'read' && typeof action.path === 'string') {
        this.prerequisiteManager.trackReadTool({ file_path: action.path });
      } else if (typeof action?.command === 'string') {
        this.prerequisiteManager.checkBashPrerequisites(action.command);
      }
    }
  }

  private settle(active: ActiveTurn): void {
    if (active.settled) return;
    active.settled = true;
    for (const event of active.mapper.closeOpenTools(active.stopped ? 'Interrupted.' : 'Did not complete.')) {
      active.events.enqueue(event);
    }
    for (const [id, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(id);
      pending.resolve(false);
    }
    const usage = active.mapper.usage;
    active.events.enqueue({ type: 'complete', ...(usage && { usage }) });
    active.events.complete();
    if (this.active === active) this.active = undefined;
    active.resolve();
  }

  private interruptTurn(active: ActiveTurn): void {
    if (active.settled) return;
    const client = this.client;
    if (client && active.turnId && this.threadId) {
      void client.request('turn/interrupt', { threadId: this.threadId, turnId: active.turnId }, 10_000)
        .catch(() => { if (!active.settled) { this.closeClient(); this.settle(active); } });
      // Hard stop if Codex does not confirm promptly.
      setTimeout(() => { if (!active.settled) { this.closeClient(); this.settle(active); } }, 15_000).unref?.();
    } else if (!active.turnId) {
      // Not started yet; runTurn will notice `stopped`. Make sure the stream ends.
      setTimeout(() => { if (!active.settled) this.settle(active); }, 2_000).unref?.();
    }
  }

  stopTurn(): boolean {
    const active = this.active;
    if (!active || active.settled) return false;
    active.stopped = true;
    for (const [id, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(id);
      pending.resolve(false);
    }
    this.interruptTurn(active);
    return true;
  }

  async abort(_reason?: string): Promise<void> {
    this.emitAutomationEvent('Stop', { hook_event_name: 'Stop' });
    this.stopTurn();
  }

  forceAbort(_reason?: AbortReason): void {
    const active = this.active;
    if (!active || active.settled) return;
    active.stopped = true;
    if (active.turnId) this.interruptTurn(active);
    // Do not wait: end the Craft stream now. A late Codex completion is ignored.
    this.settle(active);
  }

  isProcessing(): boolean {
    return !!this.active && !this.active.settled;
  }

  // ============================================================
  // Server requests: approvals and Craft tool calls
  // ============================================================

  private async handleServerRequest(method: string, raw: unknown): Promise<unknown> {
    const params = object(raw) ?? {};
    switch (method) {
      case 'item/tool/call':
        return this.runDynamicTool(params);
      case 'item/commandExecution/requestApproval': {
        const command = typeof params.command === 'string' ? params.command : '';
        const auth = await this.authorize('Bash', {
          command,
          ...(typeof params.reason === 'string' && { description: params.reason }),
        }, { escalation: true });
        return { decision: auth.ok ? 'accept' : 'decline' };
      }
      case 'item/fileChange/requestApproval': {
        const paths = this.fileChangePaths.get(String(params.itemId)) ?? [];
        if (typeof params.grantRoot === 'string') paths.push(params.grantRoot);
        if (paths.length === 0) return { decision: 'decline' };
        for (const path of paths) {
          const auth = await this.authorize(existsSync(path) ? 'Edit' : 'Write', { file_path: path }, { escalation: true });
          if (!auth.ok) return { decision: 'decline' };
        }
        return { decision: 'accept' };
      }
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null };
      case 'execCommandApproval':
      case 'applyPatchApproval':
        return { decision: 'denied' };
      default:
        throw new Error(`Craft does not support ${method}.`);
    }
  }

  private async runDynamicTool(params: Json): Promise<Json> {
    let toolName = typeof params.tool === 'string' ? params.tool : '';
    let input = object(params.arguments) ?? {};
    if (typeof params.namespace === 'string' && params.namespace) toolName = `${params.namespace}__${toolName}`;
    if (toolName === CRAFT_CALL_TOOL) {
      toolName = typeof input.tool === 'string' ? input.tool : '';
      input = object(input.arguments) ?? {};
    }
    toolName = fromCodexToolName(toolName);
    const reply = (text: string, success: boolean) => ({ success, contentItems: [{ type: 'inputText', text }] });
    const bare = toolName.startsWith('mcp__session__') ? toolName.slice('mcp__session__'.length) : toolName;
    const isSessionTool = SESSION_TOOL_NAMES.has(bare);
    if (!isSessionTool && !toolName.startsWith('mcp__')) return reply(`Unknown Craft tool: ${toolName || '(none)'}`, false);

    const intent = typeof input._intent === 'string' ? input._intent : undefined;
    const auth = await this.authorize(isSessionTool ? `mcp__session__${bare}` : toolName, input, { escalation: false });
    if (!auth.ok) return reply(auth.reason, false);
    const args = { ...auth.input };
    delete args._intent;
    delete args._displayName;

    try {
      if (isSessionTool) {
        const result = await this.executeSessionTool(bare, args);
        return reply(result.content, !result.isError);
      }
      const pool = this.config.mcpPool;
      if (!pool?.isProxyTool(toolName)) return reply(`Craft tool ${toolName} is not available. Its source may be off.`, false);
      const result = await pool.callTool(toolName, args, { intent });
      return reply(result.content, !result.isError);
    } catch (error) {
      return reply(error instanceof Error ? error.message : String(error), false);
    }
  }

  /** Craft's pre-tool pipeline: mode rules, source activation, prerequisites, guarded check, prompts. */
  private async authorize(toolName: string, input: Record<string, unknown>, options: { escalation: boolean }): Promise<Authorization> {
    const sessionId = this.config.session?.id || this._sessionId;
    const rootPath = this.config.workspace.rootPath ?? this.workingDirectory;
    const rtkContext: RtkContext | undefined = getRtkEnabled()
      ? { enabled: true, path: getRtkPath(), exclude: getRtkExcludeCommands() } : undefined;
    const buildInput = (): PreToolUseInput => ({
      toolName,
      input,
      sessionId,
      permissionMode: this.permissionManager.getPermissionMode(),
      workspaceRootPath: rootPath,
      workspaceId: extractWorkspaceSlug(rootPath, this.config.workspace.id),
      plansFolderPath: getSessionPlansPath(rootPath, sessionId),
      dataFolderPath: getSessionDataPath(rootPath, sessionId),
      workingDirectory: this.config.session?.workingDirectory,
      activeSourceSlugs: Array.from(this.sourceManager.getActiveSlugs()),
      allSourceSlugs: this.sourceManager.getAllSources().map(s => s.config.slug),
      hasSourceActivation: !!this.onSourceActivationRequest,
      permissionManager: this.permissionManager,
      prerequisiteManager: this.prerequisiteManager,
      rtkContext,
      onDebug: msg => this.debug(`CodexPreToolUse(${sessionId}): ${msg}`),
    });

    let check = runPreToolUseChecks(buildInput());
    if (check.type === 'source_activation_needed') {
      const { sourceSlug, sourceExists } = check;
      if (!this.onSourceActivationRequest || !sourceExists) {
        return { ok: false, reason: sourceExists
          ? `Source "${sourceSlug}" is not active. Ask the user to enable it.`
          : `Source "${sourceSlug}" does not exist yet. It needs to be created and configured first.` };
      }
      try {
        if (!(await this.onSourceActivationRequest(sourceSlug))) {
          return { ok: false, reason: `Source "${sourceSlug}" could not be activated.` };
        }
      } catch (error) {
        return { ok: false, reason: `Source "${sourceSlug}" could not be activated: ${error instanceof Error ? error.message : error}` };
      }
      check = runPreToolUseChecks(buildInput());
      if (check.type === 'source_activation_needed') return { ok: false, reason: `Source "${sourceSlug}" is still not active.` };
    }

    if (needsGuardedModeCheck(check, { sessionId, toolName }, this.guardedModeCheck)) {
      check = await applyGuardedModeCheck(check, buildInput(), this.guardedModeCheck);
    }

    switch (check.type) {
      case 'allow':
        return { ok: true, input };
      case 'modify':
        // Codex runs its own command; a rewritten shell command cannot be substituted.
        return { ok: true, input: options.escalation ? input : check.input };
      case 'call_llm_intercept':
      case 'spawn_session_intercept':
        return { ok: true, input };
      case 'block':
        return { ok: false, reason: check.reason };
      case 'prompt': {
        if (!this.onPermissionRequest) return { ok: false, reason: 'Permission required, but nobody can answer the prompt. Denied for safety.' };
        const requestId = `codex-perm-${Date.now()}-${++this.permissionCounter}`;
        const allowed = await new Promise<boolean>(resolve => {
          this.pendingPermissions.set(requestId, { resolve, remember: check.remember });
          this.onPermissionRequest!({
            requestId,
            toolName,
            command: check.command,
            description: check.description,
            type: check.promptType,
            appName: check.appName,
            reason: check.reason,
            impact: check.impact,
            requiresSystemPrompt: check.requiresSystemPrompt,
            canRemember: check.promptType === 'admin_approval' ? undefined : !!check.remember,
            rememberForMinutes: check.rememberForMinutes,
            commandHash: check.commandHash,
            approvalTtlSeconds: check.approvalTtlSeconds,
          });
        });
        if (!allowed) return { ok: false, reason: 'Permission denied by the user.' };
        return { ok: true, input: check.modifiedInput && !options.escalation ? check.modifiedInput : input };
      }
      default:
        return { ok: false, reason: 'Blocked by Craft permissions.' };
    }
  }

  respondToPermission(requestId: string, allowed: boolean, alwaysAllow?: boolean): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return;
    this.pendingPermissions.delete(requestId);
    if (alwaysAllow && allowed && pending.remember) this.permissionManager.remember(pending.remember);
    pending.resolve(allowed);
  }

  // ============================================================
  // Session tools
  // ============================================================

  private getSessionToolContext(): SessionToolContext {
    if (this.sessionToolContext) return this.sessionToolContext;
    const sessionId = this.config.session?.id || '';
    this.sessionToolContext = createClaudeContext({
      sessionId,
      workspacePath: this.config.workspace.rootPath,
      workspaceId: this.config.workspace.id,
      onPlanSubmitted: (planPath: string) => {
        setLastPlanFilePath(sessionId, planPath);
        this.onPlanSubmitted?.(planPath);
      },
      onAuthRequest: (request: unknown) => { this.onAuthRequest?.(request as never); },
    });
    attachSessionSelfManagementBindings(this.sessionToolContext, sessionId);
    return this.sessionToolContext;
  }

  private async executeSessionTool(toolName: string, args: Record<string, unknown>): Promise<{ content: string; isError: boolean }> {
    try {
      if (toolName === 'call_llm') {
        const result = await this.preExecuteCallLlm(args);
        return { content: result.text || '(Model returned empty response)', isError: false };
      }
      if (toolName === 'spawn_session') {
        const result = await this.preExecuteSpawnSession(args);
        return { content: JSON.stringify(result, null, 2), isError: false };
      }
      if (toolName === 'browser_tool') {
        const browserFns = getSessionScopedToolCallbacks(this._sessionId)?.browserPaneFns;
        if (!browserFns) return { content: 'Browser window controls are not available. This tool requires the desktop app.', isError: true };
        try {
          const result = await executeBrowserToolCommand({ command: (args.command as string | string[]) ?? '', fns: browserFns, sessionId: this._sessionId });
          let content = result.output;
          if (result.image) {
            const sessionPath = getSessionPath(this.config.workspace.rootPath, this._sessionId);
            const ext = result.image.mimeType === 'image/jpeg' ? 'jpg' : 'png';
            const saved = saveBinaryResponse(sessionPath, `browser-screenshot.${ext}`, Buffer.from(result.image.data, 'base64'), result.image.mimeType);
            content += saved.type === 'file_download'
              ? `\n\nSaved screenshot: ${saved.path}\n\n\`\`\`image-preview\n${JSON.stringify({ src: saved.path, title: 'Browser Screenshot' }, null, 2)}\n\`\`\``
              : `\n\n[Screenshot captured but failed to save: ${saved.error}]`;
          }
          return { content, isError: false };
        } catch (error) {
          const rawCode = (error as { code?: unknown } | null)?.code;
          const msg = error instanceof Error ? error.message : String(error);
          return { content: mapBrowserToolErrorCode(typeof rawCode === 'string' ? rawCode : '') ?? msg, isError: true };
        }
      }
      const def = SESSION_TOOL_REGISTRY.get(toolName);
      if (!def?.handler) return { content: `Session tool ${toolName} is not available in Codex sessions.`, isError: true };
      const result: SessionToolResult = await def.handler(this.getSessionToolContext(), args);
      return { content: result.content.map(c => c.text).join('\n'), isError: !!result.isError };
    } catch (error) {
      return { content: `Session tool error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  }

  // Sources are synced into the pool by BaseAgent; Codex sees them via dynamic tools.
  override async setSourceServers(
    mcpServers: Record<string, SdkMcpServerConfig>, apiServers: Record<string, unknown>, intendedSlugs?: string[],
  ): Promise<void> {
    await super.setSourceServers(mcpServers, apiServers, intendedSlugs);
  }

  // ============================================================
  // Auxiliary completions (titles, call_llm)
  // ============================================================

  private async ephemeralCompletion(request: LLMQueryRequest): Promise<LLMQueryResult> {
    const host = getNativeCodexHost();
    if (!host) throw new Error('Native Codex runtime is not configured on this host.');
    const client = await startCodexSessionClient(host, tmpdir());
    try {
      const model = this.modelSlug(request.model?.startsWith(NATIVE_CODEX_MODEL_PREFIX) ? request.model : this._model);
      const started = object(await client.request('thread/start', {
        cwd: tmpdir(), ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
        ...(model && { model }),
        ...(request.systemPrompt && { developerInstructions: request.systemPrompt }),
        dynamicTools: [],
      }, 60_000));
      const threadId = object(started?.thread)?.id;
      if (typeof threadId !== 'string') throw new Error('Codex did not start a completion thread.');
      let text = '';
      let usage: CodexTokenTotals | undefined;
      const completed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Codex completion timed out after ${LLM_QUERY_TIMEOUT_MS / 1000}s`)), LLM_QUERY_TIMEOUT_MS);
        client.onNotification((method, raw) => {
          const p = object(raw);
          if (p?.threadId !== threadId) return;
          const item = object(p.item);
          if (method === 'item/completed' && item?.type === 'agentMessage' && typeof item.text === 'string') text = item.text;
          if (method === 'thread/tokenUsage/updated') usage = tokenTotals(object(p.tokenUsage)?.total) ?? usage;
          if (method === 'turn/completed') {
            clearTimeout(timer);
            const turn = object(p.turn);
            if (turn?.status === 'completed') resolve();
            else reject(new Error(String(object(turn?.error)?.message ?? 'Codex completion failed.')));
          }
        });
        client.onClose(() => { clearTimeout(timer); reject(new Error('Codex runtime closed.')); });
      });
      await client.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: request.prompt, text_elements: [] }],
        effort: 'low',
        ...(request.outputSchema && { outputSchema: request.outputSchema }),
      }, 60_000);
      await completed;
      return { text, model: model ? `${NATIVE_CODEX_MODEL_PREFIX}${model}` : this._model, inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens };
    } finally {
      await client.closeAndWait().catch(() => undefined);
    }
  }

  async runMiniCompletion(prompt: string): Promise<string | null> {
    try {
      const result = await this.ephemeralCompletion({ prompt });
      return result.text.trim() || null;
    } catch (error) {
      this.debug(`Codex mini completion failed: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  async queryLlm(request: LLMQueryRequest): Promise<LLMQueryResult> {
    return this.ephemeralCompletion(request);
  }

  // ============================================================
  // Lifecycle
  // ============================================================

  override destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.forceAbort(AbortReason.UserStop);
    if (this.config.session?.id) unregisterSessionScopedToolCallbacks(this.config.session.id);
    this.sessionToolContext = null;
    this.closeClient();
    super.destroy();
  }

  async disposeForRestart(): Promise<void> {
    this.stopConfigWatcher();
    if (this.config.session?.id) unregisterSessionScopedToolCallbacks(this.config.session.id);
    this.sessionToolContext = null;
    const client = this.client;
    this.client = undefined;
    this.loadedThreadId = null;
    await client?.closeAndWait().catch(() => undefined);
  }

  async updateRuntimeConfig(update: { model: string }): Promise<boolean> {
    // Model/effort/sandbox are per-turn settings in Codex; nothing to restart.
    this._model = update.model;
    this.config = { ...this.config, model: update.model };
    return true;
  }
}
