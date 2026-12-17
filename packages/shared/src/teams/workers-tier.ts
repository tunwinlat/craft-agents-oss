/**
 * Worker model resolution + tier rule. CONTRACT STUB — implemented by the shared-layer owner.
 * Pure (connections are passed in), so server, validation and settings share one answer.
 */
import type { LlmConnection } from '../config/llm-connections.ts';
import type { TeamWorkersConfig, WorkerTierCheck } from './types.ts';

export interface ResolveWorkerModelInput {
  config: TeamWorkersConfig;
  /** The member's live (or, for settings, configured) connection slug + model id. Model undefined → connection default. */
  member: { connection?: string; model?: string };
  connections: LlmConnection[];
  /** Workspace/app default connection slug when the member has none. */
  defaultConnection?: string;
}

/**
 * Resolve the worker model for this member under the team config and check the tier rule.
 * ok → `workerModel` is what the task must run on. !ok → never substitute; refuse with `message`.
 */
export function resolveWorkerModel(_input: ResolveWorkerModelInput): WorkerTierCheck {
  throw new Error('not implemented');
}
