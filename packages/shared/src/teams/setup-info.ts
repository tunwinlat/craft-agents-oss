/**
 * Agent Teams — setup info
 *
 * What team profiles can use in a workspace: LLM connections (with model ids), sources, skills.
 * Used by the team editor UI and the `team_setup_info` agent tool.
 */

import { getLlmConnections, getDefaultLlmConnection } from '../config/storage.ts';
import { getDefaultModelsForConnection, type LlmConnection } from '../config/llm-connections.ts';
import { loadWorkspaceConfig } from '../workspaces/storage.ts';
import { loadWorkspaceSources } from '../sources/storage.ts';
import { loadAllSkills } from '../skills/storage.ts';
import type { TeamSetupInfo } from './types.ts';

export interface TeamSetupInfoOptions {
  /** Override the configured LLM connections (tests). */
  connections?: LlmConnection[];
  /** Override the default connection slug (tests). */
  defaultConnection?: string | null;
}

/** Model ids available on a connection: its explicit list, else the provider's defaults. */
export function getConnectionModelIds(connection: LlmConnection): string[] {
  let models: Array<{ id: string } | string> = connection.models ?? [];
  if (models.length === 0) {
    try {
      models = getDefaultModelsForConnection(connection.providerType, connection.piAuthProvider);
    } catch {
      models = [];
    }
  }
  const ids = models
    .map(m => (typeof m === 'string' ? m : m?.id))
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  return Array.from(new Set(ids));
}

/** Workspace default connection slug (workspace config, then app default), if any. */
export function getEffectiveDefaultConnection(workspaceRoot: string, connections: LlmConnection[], appDefault?: string | null): string | undefined {
  let workspaceDefault: string | undefined;
  try {
    workspaceDefault = loadWorkspaceConfig(workspaceRoot)?.defaults?.defaultLlmConnection;
  } catch {
    workspaceDefault = undefined;
  }
  if (workspaceDefault && connections.some(c => c.slug === workspaceDefault)) return workspaceDefault;
  if (appDefault && connections.some(c => c.slug === appDefault)) return appDefault;
  return connections[0]?.slug;
}

export function getTeamSetupInfo(workspaceRoot: string, options: TeamSetupInfoOptions = {}): TeamSetupInfo {
  const connections = options.connections ?? safe(() => getLlmConnections(), []);
  const appDefault = options.defaultConnection !== undefined
    ? options.defaultConnection
    : safe(() => getDefaultLlmConnection(), null);
  const defaultSlug = getEffectiveDefaultConnection(workspaceRoot, connections, appDefault);

  const sources = safe(() => loadWorkspaceSources(workspaceRoot), []).map(s => ({
    slug: s.config.slug,
    name: s.config.name,
    type: s.config.type,
  }));

  const skills = safe(() => loadAllSkills(workspaceRoot), []).map(s => ({
    slug: s.slug,
    name: s.metadata.name,
    description: s.metadata.description,
  }));

  return {
    connections: connections.map(c => ({
      slug: c.slug,
      name: c.name,
      providerType: c.providerType,
      models: getConnectionModelIds(c),
      ...(c.defaultModel ? { defaultModel: c.defaultModel } : {}),
      ...(c.slug === defaultSlug ? { isDefault: true } : {}),
    })),
    sources,
    skills,
  };
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
