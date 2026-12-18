import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'path'
import { RPC_CHANNELS, type PrivatePinResult } from '@craft-agent/shared/protocol'
import { getPreferencesPath, getSessionDraft, setSessionDraft, deleteSessionDraft, getAllSessionDrafts, getWorkspaceByNameOrId, getDefaultThinkingLevel, setDefaultThinkingLevel } from '@craft-agent/shared/config'
import { isValidThinkingLevel, normalizeThinkingLevel, THINKING_LEVEL_IDS } from '@craft-agent/shared/agent/thinking-levels'

const VALID_THINKING_LEVELS_LIST = THINKING_LEVEL_IDS.map(id => `'${id}'`).join(', ')
import { getWorkspaceOrThrow } from '@craft-agent/server-core/handlers'
import type { RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { requestClientOpenFileDialog } from '@craft-agent/server-core/transport'
import { isValidWorkingDirectory } from '../../utils/path-validation'
import { assertCanSeeSession, canSeeSession, privateLockedError, privateUnlocks as defaultPrivateUnlocks, sessionsLoaded } from '../../sessions/private-access'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.workspace.SETTINGS_GET,
  RPC_CHANNELS.workspace.SETTINGS_UPDATE,
  RPC_CHANNELS.workspace.PRIVATE_ENABLE,
  RPC_CHANNELS.workspace.PRIVATE_DISABLE,
  RPC_CHANNELS.workspace.PRIVATE_UNLOCK,
  RPC_CHANNELS.workspace.PRIVATE_LOCK,
  RPC_CHANNELS.workspace.PRIVATE_CHANGE_PIN,
  RPC_CHANNELS.preferences.READ,
  RPC_CHANNELS.preferences.WRITE,
  RPC_CHANNELS.drafts.GET,
  RPC_CHANNELS.drafts.SET,
  RPC_CHANNELS.drafts.DELETE,
  RPC_CHANNELS.drafts.GET_ALL,
  RPC_CHANNELS.input.GET_AUTO_CAPITALISATION,
  RPC_CHANNELS.input.SET_AUTO_CAPITALISATION,
  RPC_CHANNELS.input.GET_SEND_MESSAGE_KEY,
  RPC_CHANNELS.input.SET_SEND_MESSAGE_KEY,
  RPC_CHANNELS.input.GET_SPELL_CHECK,
  RPC_CHANNELS.input.SET_SPELL_CHECK,
  RPC_CHANNELS.power.GET_KEEP_AWAKE,
  RPC_CHANNELS.appearance.GET_RICH_TOOL_DESCRIPTIONS,
  RPC_CHANNELS.appearance.SET_RICH_TOOL_DESCRIPTIONS,
  RPC_CHANNELS.caching.GET_EXTENDED_PROMPT_CACHE,
  RPC_CHANNELS.caching.SET_EXTENDED_PROMPT_CACHE,
  RPC_CHANNELS.caching.GET_ENABLE_1M_CONTEXT,
  RPC_CHANNELS.caching.SET_ENABLE_1M_CONTEXT,
  RPC_CHANNELS.sessions.GET_MODEL,
  RPC_CHANNELS.sessions.SET_MODEL,
  RPC_CHANNELS.settings.GET_DEFAULT_THINKING_LEVEL,
  RPC_CHANNELS.settings.SET_DEFAULT_THINKING_LEVEL,
  RPC_CHANNELS.settings.GET_AUTO_COMPACT_WINDOW,
  RPC_CHANNELS.settings.SET_AUTO_COMPACT_WINDOW,
  RPC_CHANNELS.settings.GET_SUBAGENT_MODEL,
  RPC_CHANNELS.settings.SET_SUBAGENT_MODEL,
  RPC_CHANNELS.tools.GET_BROWSER_TOOL_ENABLED,
  RPC_CHANNELS.tools.SET_BROWSER_TOOL_ENABLED,
  RPC_CHANNELS.sharing.GET_STATUS,
  RPC_CHANNELS.sharing.SET_ENABLED,
  RPC_CHANNELS.settings.GET_NETWORK_PROXY,
  RPC_CHANNELS.dialog.OPEN_FOLDER,
  RPC_CHANNELS.rtk.GET_ENABLED,
  RPC_CHANNELS.rtk.SET_ENABLED,
  RPC_CHANNELS.rtk.GET_STATUS,
  RPC_CHANNELS.rtk.GET_GAIN,
] as const

export function registerSettingsHandlers(server: RpcServer, deps: HandlerDeps): void {
  const privateUnlocks = deps.privateUnlocks ?? defaultPrivateUnlocks
  /** PRIVATE_LOCKED unless this connection may see the session (no-op for a non-private or unknown one). */
  const guardSession = (ctx: { clientId: string }, sessionId: string) =>
    assertCanSeeSession(ctx, deps.sessionManager.getSessionSnapshot(sessionId), privateUnlocks)
  /**
   * Drafts live outside the session map (drafts.json), so their guard waits for the map to load
   * (an unknown session would otherwise pass as non-private) and fails closed if it couldn't.
   */
  const guardDraft = async (ctx: { clientId: string }, sessionId: string) => {
    if (!(await sessionsLoaded(deps.sessionManager))) throw privateLockedError()
    guardSession(ctx, sessionId)
  }

  // ============================================================
  // Settings - Default Thinking Level (App-Level)
  // ============================================================

  server.handle(RPC_CHANNELS.settings.GET_DEFAULT_THINKING_LEVEL, async () => {
    return getDefaultThinkingLevel()
  })

  server.handle(RPC_CHANNELS.settings.SET_DEFAULT_THINKING_LEVEL, async (_ctx, level: string) => {
    if (!isValidThinkingLevel(level)) {
      throw new Error(`Invalid thinking level: ${level}. Valid values: ${VALID_THINKING_LEVELS_LIST}`)
    }
    const success = setDefaultThinkingLevel(level)
    if (!success) {
      throw new Error('Failed to persist default thinking level')
    }
    return { success: true }
  })

  // Claude auto-compact window (tokens); null = the SDK default. Applies to new and restarted sessions.
  server.handle(RPC_CHANNELS.settings.GET_AUTO_COMPACT_WINDOW, async () => {
    const { getAutoCompactWindow } = await import('@craft-agent/shared/config/storage')
    return getAutoCompactWindow() ?? null
  })

  server.handle(RPC_CHANNELS.settings.SET_AUTO_COMPACT_WINDOW, async (_ctx, tokens: number | null) => {
    if (tokens !== null && !(Number.isInteger(tokens) && tokens >= 100_000 && tokens <= 1_000_000)) {
      throw new Error(`Invalid auto-compact window: ${tokens}. Use 100000–1000000 tokens, or null for the default.`)
    }
    const { setAutoCompactWindow } = await import('@craft-agent/shared/config/storage')
    setAutoCompactWindow(tokens)
  })

  // Default model for Claude subagents; null = the session's model.
  server.handle(RPC_CHANNELS.settings.GET_SUBAGENT_MODEL, async () => {
    const { getSubagentModel } = await import('@craft-agent/shared/config/storage')
    return getSubagentModel() ?? null
  })

  server.handle(RPC_CHANNELS.settings.SET_SUBAGENT_MODEL, async (_ctx, model: string | null) => {
    const { SUBAGENT_MODELS, setSubagentModel } = await import('@craft-agent/shared/config/storage')
    if (model !== null && !(SUBAGENT_MODELS as readonly string[]).includes(model)) {
      throw new Error(`Invalid subagent model: ${model}. Valid values: ${SUBAGENT_MODELS.join(', ')}, or null`)
    }
    setSubagentModel(model as typeof SUBAGENT_MODELS[number] | null)
  })

  // ============================================================
  // Settings - Model (Session-Specific)
  // ============================================================

  // Get session-specific model
  server.handle(RPC_CHANNELS.sessions.GET_MODEL, async (_ctx, sessionId: string, _workspaceId: string): Promise<string | null> => {
    const session = await deps.sessionManager.getSession(sessionId)
    return session?.model ?? null
  })

  // Set session-specific model (and optionally connection)
  server.handle(RPC_CHANNELS.sessions.SET_MODEL, async (_ctx, sessionId: string, workspaceId: string, model: string | null, connection?: string) => {
    await deps.sessionManager.updateSessionModel(sessionId, workspaceId, model, connection)
    deps.platform.logger.info(`Session ${sessionId} model updated to: ${model}${connection ? ` (connection: ${connection})` : ''}`)
  })

  // Open native folder dialog for selecting working directory (routed to client)
  server.handle(RPC_CHANNELS.dialog.OPEN_FOLDER, async (ctx) => {
    const result = await requestClientOpenFileDialog(server, ctx.clientId, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Working Directory',
    })
    return result.canceled ? null : result.filePaths[0]
  })

  // ============================================================
  // Workspace Settings (per-workspace configuration)
  // ============================================================

  // Get workspace settings (model, permission mode, working directory, credential strategy)
  server.handle(RPC_CHANNELS.workspace.SETTINGS_GET, async (_ctx, workspaceId: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) {
      deps.platform.logger.error(`Workspace not found: ${workspaceId}`)
      return null
    }

    // Load workspace config
    const { loadWorkspaceConfig } = await import('@craft-agent/shared/workspaces')
    const config = loadWorkspaceConfig(workspace.rootPath)

    return {
      name: config?.name,
      model: config?.defaults?.model,
      permissionMode: config?.defaults?.permissionMode,
      cyclablePermissionModes: config?.defaults?.cyclablePermissionModes,
      thinkingLevel: normalizeThinkingLevel(config?.defaults?.thinkingLevel),
      codingMode: config?.defaults?.codingMode === true,
      workingDirectory: config?.defaults?.workingDirectory,
      localMcpEnabled: config?.localMcpServers?.enabled ?? true,
      defaultLlmConnection: config?.defaults?.defaultLlmConnection,
      enabledSourceSlugs: config?.defaults?.enabledSourceSlugs ?? [],
      chatStarters: config?.chatStarters ?? [],
      privateSessionsEnabled: !!config?.privateSessions,
    }
  })

  // ============================================================
  // Private sessions (PIN-guarded list per workspace)
  // ============================================================

  const loadPrivate = async (workspaceId: string) => {
    const workspace = getWorkspaceOrThrow(workspaceId)
    const { loadWorkspaceConfig, saveWorkspaceConfig } = await import('@craft-agent/shared/workspaces')
    const config = loadWorkspaceConfig(workspace.rootPath)
    if (!config) throw new Error(`Failed to load workspace config: ${workspaceId}`)
    return { workspace, config, save: () => saveWorkspaceConfig(workspace.rootPath, config) }
  }

  /**
   * Check a PIN for this connection. A successful check of a legacy-parameter hash is saved
   * re-hashed to the current parameters, but only if the stored hash is still the one that verified
   * (a PIN change or disable that raced the slow hash wins, and the check then counts as failed).
   */
  const checkPin = async (ctx: { clientId: string }, workspaceId: string, pin: unknown) => {
    const { checkPrivatePin } = await import('@craft-agent/shared/workspaces')
    const loaded = await loadPrivate(workspaceId)
    const verifiedHash = loaded.config.privateSessions?.pinHash
    const result = await checkPrivatePin(loaded.workspace.id, String(pin ?? ''), loaded.config.privateSessions, { clientKey: ctx.clientId })
    if (!result.ok) return { ...loaded, result }
    // The hash takes a while. A PIN change or disable that finished meanwhile makes this check stale: refuse it.
    const current = await loadPrivate(workspaceId)
    if (current.config.privateSessions?.pinHash !== verifiedHash) {
      return { ...loaded, result: { ok: false, code: 'wrong_pin', error: 'The PIN changed while it was being checked. Try again.' } as const }
    }
    if (result.rehash) {
      current.config.privateSessions = result.rehash
      current.save()
      deps.platform.logger.info(`Private sessions PIN hash upgraded to current parameters for workspace ${workspaceId}`)
    }
    return { ...loaded, result }
  }

  server.handle(RPC_CHANNELS.workspace.PRIVATE_ENABLE, async (_ctx, workspaceId: string, pin: string): Promise<PrivatePinResult> => {
    const { hashPrivatePin, isValidPrivatePin } = await import('@craft-agent/shared/workspaces')
    if (!isValidPrivatePin(pin)) return { ok: false, code: 'invalid_format', error: 'The PIN must be exactly 6 digits.' }
    const { config, save } = await loadPrivate(workspaceId)
    if (config.privateSessions) return { ok: false, code: 'already_enabled', error: 'Private sessions are already on. Change the PIN instead.' }
    const hashed = await hashPrivatePin(pin)
    // The hash took a while: re-check that nobody enabled Private in the meantime
    const { config: fresh, save: saveFresh } = await loadPrivate(workspaceId)
    if (fresh.privateSessions) return { ok: false, code: 'already_enabled', error: 'Private sessions are already on. Change the PIN instead.' }
    fresh.privateSessions = hashed
    saveFresh()
    deps.platform.logger.info(`Private sessions enabled for workspace ${workspaceId}`)
    return { ok: true }
  })

  // The right PIN unlocks Private for this connection only (a window / web tab), with a sliding TTL.
  // The unlock is keyed by the workspace's id as stored, whatever name/id form the caller used.
  server.handle(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, async (ctx, workspaceId: string, pin: string): Promise<PrivatePinResult> => {
    const { workspace, result } = await checkPin(ctx, workspaceId, pin)
    if (!result.ok) return result
    privateUnlocks.unlock(ctx.clientId, workspace.id)
    return { ok: true }
  })

  // Lock Private again for this connection. Idempotent; an unknown workspace locks nothing.
  server.handle(RPC_CHANNELS.workspace.PRIVATE_LOCK, async (ctx, workspaceId: string): Promise<void> => {
    if (typeof workspaceId !== 'string' || !workspaceId) return
    privateUnlocks.lock(ctx.clientId, workspaceId)
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (workspace && workspace.id !== workspaceId) privateUnlocks.lock(ctx.clientId, workspace.id)
  })

  server.handle(RPC_CHANNELS.workspace.PRIVATE_CHANGE_PIN, async (ctx, workspaceId: string, pin: string, newPin: string): Promise<PrivatePinResult> => {
    const { hashPrivatePin, isValidPrivatePin } = await import('@craft-agent/shared/workspaces')
    if (!isValidPrivatePin(newPin)) return { ok: false, code: 'invalid_format', error: 'The new PIN must be exactly 6 digits.' }
    const { workspace, result: check } = await checkPin(ctx, workspaceId, pin)
    if (!check.ok) return check
    const hashed = await hashPrivatePin(newPin)
    const { config, save } = await loadPrivate(workspaceId)
    if (!config.privateSessions) return { ok: false, code: 'not_enabled', error: 'Private sessions are not enabled for this workspace.' }
    config.privateSessions = hashed
    save()
    // Unlocks made with the old PIN end, on every connection (this one included)
    privateUnlocks.lockWorkspace(workspace.id)
    deps.platform.logger.info(`Private sessions PIN changed for workspace ${workspaceId}`)
    return { ok: true }
  })

  server.handle(RPC_CHANNELS.workspace.PRIVATE_DISABLE, async (ctx, workspaceId: string, pin: string): Promise<PrivatePinResult & { moved?: number }> => {
    const { workspace, result: check } = await checkPin(ctx, workspaceId, pin)
    if (!check.ok) return check
    const { config, save } = await loadPrivate(workspaceId)
    delete config.privateSessions
    save()
    privateUnlocks.lockWorkspace(workspace.id)
    // Nothing stays hidden behind a PIN that no longer exists
    const moved = await deps.sessionManager.clearPrivateSessions(workspace.id)
    deps.platform.logger.info(`Private sessions disabled for workspace ${workspaceId}; ${moved} session(s) moved back`)
    return { ok: true, moved }
  })

  // Update a workspace setting
  server.handle(RPC_CHANNELS.workspace.SETTINGS_UPDATE, async (_ctx, workspaceId: string, key: string, value: unknown) => {
    const workspace = getWorkspaceOrThrow(workspaceId)
    const normalizedValue = key === 'workingDirectory' && typeof value === 'string'
      ? value.trim()
      : value

    // Validate key is a known workspace setting
    const validKeys = ['name', 'model', 'enabledSourceSlugs', 'permissionMode', 'cyclablePermissionModes', 'thinkingLevel', 'codingMode', 'workingDirectory', 'localMcpEnabled', 'defaultLlmConnection', 'chatStarters']
    if (!validKeys.includes(key)) {
      throw new Error(`Invalid workspace setting key: ${key}. Valid keys: ${validKeys.join(', ')}`)
    }

    // Validate defaultLlmConnection exists before saving
    if (key === 'defaultLlmConnection' && normalizedValue !== undefined && normalizedValue !== null) {
      const { getLlmConnection } = await import('@craft-agent/shared/config/storage')
      if (!getLlmConnection(normalizedValue as string)) {
        throw new Error(`LLM connection "${normalizedValue}" not found`)
      }
    }

    if (key === 'workingDirectory' && normalizedValue !== undefined && normalizedValue !== null) {
      const validation = isValidWorkingDirectory(String(normalizedValue))
      if (!validation.valid) {
        throw new Error(validation.reason!)
      }
    }

    const { loadWorkspaceConfig, saveWorkspaceConfig } = await import('@craft-agent/shared/workspaces')
    const config = loadWorkspaceConfig(workspace.rootPath)
    if (!config) {
      throw new Error(`Failed to load workspace config: ${workspaceId}`)
    }

    // Handle 'name' specially - it's a top-level config property, not in defaults
    if (key === 'name') {
      config.name = String(normalizedValue).trim()
    } else if (key === 'localMcpEnabled') {
      // Store in localMcpServers.enabled (top-level, not in defaults)
      config.localMcpServers = config.localMcpServers || { enabled: true }
      config.localMcpServers.enabled = Boolean(normalizedValue)
    } else if (key === 'codingMode') {
      // Stored only when on, so workspaces that never enable it keep an unchanged config
      config.defaults = config.defaults || {}
      if (normalizedValue === true) config.defaults.codingMode = true
      else delete config.defaults.codingMode
    } else if (key === 'chatStarters') {
      // Top-level field, not in defaults
      config.chatStarters = (normalizedValue as Array<{ label: string; prompt: string }> | undefined) ?? []
    } else {
      // Update the setting in defaults
      config.defaults = config.defaults || {}
      ;(config.defaults as Record<string, unknown>)[key] = normalizedValue
    }

    // Save the config
    saveWorkspaceConfig(workspace.rootPath, config)
    deps.platform.logger.info(`Workspace setting updated: ${key} = ${JSON.stringify(normalizedValue)}`)
  })

  // ============================================================
  // User Preferences
  // ============================================================

  // Read user preferences file
  server.handle(RPC_CHANNELS.preferences.READ, async () => {
    const path = getPreferencesPath()
    if (!existsSync(path)) {
      return { content: '{}', exists: false, path }
    }
    return { content: readFileSync(path, 'utf-8'), exists: true, path }
  })

  // Write user preferences file (validates JSON before saving)
  server.handle(RPC_CHANNELS.preferences.WRITE, async (_, content: string) => {
    try {
      JSON.parse(content) // Validate JSON
      const path = getPreferencesPath()
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, 'utf-8')
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  // ============================================================
  // Session Drafts (persisted input text)
  // ============================================================

  // Get draft for a session (text + attachment refs)
  server.handle(RPC_CHANNELS.drafts.GET, async (ctx, sessionId: string) => {
    await guardDraft(ctx, sessionId)
    return getSessionDraft(sessionId)
  })

  // Set draft for a session (empty drafts are cleared)
  server.handle(RPC_CHANNELS.drafts.SET, async (ctx, sessionId: string, draft: import('@craft-agent/shared/config').SessionDraft) => {
    await guardDraft(ctx, sessionId)
    setSessionDraft(sessionId, draft)
  })

  // Delete draft for a session
  server.handle(RPC_CHANNELS.drafts.DELETE, async (_ctx, sessionId: string) => {
    deleteSessionDraft(sessionId)
  })

  // Get all drafts (for loading on app start)
  // Drafts of private sessions this connection hasn't unlocked are left out
  server.handle(RPC_CHANNELS.drafts.GET_ALL, async (ctx) => {
    // Called at app start, often before the session map is loaded: wait, or return nothing
    if (!(await sessionsLoaded(deps.sessionManager))) return {}
    const drafts = getAllSessionDrafts()
    const visible: typeof drafts = {}
    for (const [sessionId, draft] of Object.entries(drafts)) {
      const session = deps.sessionManager.getSessionSnapshot(sessionId)
      if (session && !canSeeSession(ctx, session, privateUnlocks)) continue
      visible[sessionId] = draft
    }
    return visible
  })

  // ============================================================
  // Input Settings
  // ============================================================

  // Get auto-capitalisation setting
  server.handle(RPC_CHANNELS.input.GET_AUTO_CAPITALISATION, async () => {
    const { getAutoCapitalisation } = await import('@craft-agent/shared/config/storage')
    return getAutoCapitalisation()
  })

  // Set auto-capitalisation setting
  server.handle(RPC_CHANNELS.input.SET_AUTO_CAPITALISATION, async (_ctx, enabled: boolean) => {
    const { setAutoCapitalisation } = await import('@craft-agent/shared/config/storage')
    setAutoCapitalisation(enabled)
  })

  // Get send message key setting
  server.handle(RPC_CHANNELS.input.GET_SEND_MESSAGE_KEY, async () => {
    const { getSendMessageKey } = await import('@craft-agent/shared/config/storage')
    return getSendMessageKey()
  })

  // Set send message key setting
  server.handle(RPC_CHANNELS.input.SET_SEND_MESSAGE_KEY, async (_ctx, key: 'enter' | 'cmd-enter') => {
    const { setSendMessageKey } = await import('@craft-agent/shared/config/storage')
    setSendMessageKey(key)
  })

  // Get spell check setting
  server.handle(RPC_CHANNELS.input.GET_SPELL_CHECK, async () => {
    const { getSpellCheck } = await import('@craft-agent/shared/config/storage')
    return getSpellCheck()
  })

  // Set spell check setting
  server.handle(RPC_CHANNELS.input.SET_SPELL_CHECK, async (_ctx, enabled: boolean) => {
    const { setSpellCheck } = await import('@craft-agent/shared/config/storage')
    setSpellCheck(enabled)
  })

  // ============================================================
  // Power Settings
  // ============================================================

  // Get keep awake while running setting
  server.handle(RPC_CHANNELS.power.GET_KEEP_AWAKE, async () => {
    const { getKeepAwakeWhileRunning } = await import('@craft-agent/shared/config/storage')
    return getKeepAwakeWhileRunning()
  })

  // ============================================================
  // Appearance Settings
  // ============================================================

  // Get rich tool descriptions setting
  server.handle(RPC_CHANNELS.appearance.GET_RICH_TOOL_DESCRIPTIONS, async () => {
    const { getRichToolDescriptions } = await import('@craft-agent/shared/config/storage')
    return getRichToolDescriptions()
  })

  // Set rich tool descriptions setting
  server.handle(RPC_CHANNELS.appearance.SET_RICH_TOOL_DESCRIPTIONS, async (_ctx, enabled: boolean) => {
    const { setRichToolDescriptions } = await import('@craft-agent/shared/config/storage')
    setRichToolDescriptions(enabled)
  })

  // ============================================================
  // Prompt Caching Settings
  // ============================================================

  // Get extended prompt cache (1h TTL) setting
  server.handle(RPC_CHANNELS.caching.GET_EXTENDED_PROMPT_CACHE, async () => {
    const { getExtendedPromptCache } = await import('@craft-agent/shared/config/storage')
    return getExtendedPromptCache()
  })

  // Set extended prompt cache (1h TTL) setting
  server.handle(RPC_CHANNELS.caching.SET_EXTENDED_PROMPT_CACHE, async (_ctx, enabled: boolean) => {
    const { setExtendedPromptCache } = await import('@craft-agent/shared/config/storage')
    setExtendedPromptCache(enabled)
  })

  // Get 1M context window setting
  server.handle(RPC_CHANNELS.caching.GET_ENABLE_1M_CONTEXT, async () => {
    const { getEnable1MContext } = await import('@craft-agent/shared/config/storage')
    return getEnable1MContext()
  })

  // Set 1M context window setting
  server.handle(RPC_CHANNELS.caching.SET_ENABLE_1M_CONTEXT, async (_ctx, enabled: boolean) => {
    const { setEnable1MContext } = await import('@craft-agent/shared/config/storage')
    setEnable1MContext(enabled)
  })

  // ============================================================
  // RTK Token-Optimization Settings
  // ============================================================

  // Get rtk Bash-output compression setting
  server.handle(RPC_CHANNELS.rtk.GET_ENABLED, async () => {
    const { getRtkEnabled } = await import('@craft-agent/shared/config/storage')
    return getRtkEnabled()
  })

  // Set rtk Bash-output compression setting
  server.handle(RPC_CHANNELS.rtk.SET_ENABLED, async (_ctx, enabled: boolean) => {
    const { setRtkEnabled } = await import('@craft-agent/shared/config/storage')
    setRtkEnabled(enabled)
  })

  // Detect rtk installation (used by Settings UI to swap install prompt ↔ toggle)
  server.handle(RPC_CHANNELS.rtk.GET_STATUS, async (_ctx, opts?: { forceRecheck?: boolean }) => {
    const { getRtkStatus } = await import('@craft-agent/shared/agent')
    return getRtkStatus(opts)
  })

  // Token-savings summary from `rtk gain --format json` (efficiency meter)
  server.handle(RPC_CHANNELS.rtk.GET_GAIN, async () => {
    const { getRtkGain } = await import('@craft-agent/shared/agent')
    return getRtkGain()
  })

  // ============================================================
  // Tools Settings
  // ============================================================

  server.handle(RPC_CHANNELS.tools.GET_BROWSER_TOOL_ENABLED, async () => {
    const { getBrowserToolEnabled } = await import('@craft-agent/shared/config/storage')
    return getBrowserToolEnabled()
  })

  server.handle(RPC_CHANNELS.tools.SET_BROWSER_TOOL_ENABLED, async (_ctx, enabled: boolean) => {
    const { setBrowserToolEnabled } = await import('@craft-agent/shared/config/storage')
    setBrowserToolEnabled(enabled)
  })

  // ============================================================
  // Sharing opt-in (#71): session sharing and Pages publishing are off until
  // the user turns them on and confirms the destination host. The upload
  // paths re-check this server-side; these handlers only read and change it.
  // ============================================================

  server.handle(RPC_CHANNELS.sharing.GET_STATUS, async () => {
    const { getSharingStatus } = await import('@craft-agent/shared/sharing')
    return getSharingStatus()
  })

  server.handle(RPC_CHANNELS.sharing.SET_ENABLED, async (
    _ctx,
    kind: 'session' | 'pages',
    enabled: boolean,
    acknowledgedHost?: string,
  ) => {
    const { setSharingEnabled } = await import('@craft-agent/shared/sharing')
    return setSharingEnabled(kind, enabled === true, typeof acknowledgedHost === 'string' ? acknowledgedHost : undefined)
  })

  // ============================================================
  // Network Proxy Settings
  // ============================================================

  // Get network proxy settings
  server.handle(RPC_CHANNELS.settings.GET_NETWORK_PROXY, async () => {
    const { getNetworkProxySettings } = await import('@craft-agent/shared/config/storage')
    return getNetworkProxySettings()
  })
}
