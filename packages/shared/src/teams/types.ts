/**
 * Agent Teams — shared types (contract between storage, server RPCs, runtime and UI).
 *
 * A team is a set of agent profiles (one lead + members) stored per workspace:
 *
 *   {workspaceRoot}/teams/{teamSlug}/TEAM.md
 *     ---
 *     name: Cyber Security
 *     description: Offensive and defensive security assessments
 *     icon: 🛡️
 *     lead: security-lead            # profile id of the lead
 *     ---
 *     (body = team charter: mission, how the team works, hand-off norms)
 *
 *   {workspaceRoot}/teams/{teamSlug}/profiles/{profileId}.md
 *     ---
 *     name: Security Lead            # display name
 *     role: Team lead — plans assessments and assigns work
 *     description: One line on the profile's expertise (shown on cards, used for delegation)
 *     icon: 🧭                       # optional emoji
 *     llmConnection: claude-max      # optional; slug of an existing LLM connection
 *     model: claude-opus-5-5         # optional; model id on that connection
 *     thinkingLevel: high            # optional
 *     sources: [github, linear]      # optional; workspace source slugs to enable
 *     skills: [threat-model]         # optional; skill slugs to read before relevant work
 *     ---
 *     (body = the profile's instructions)
 *
 * Sessions act as a profile via `SessionTeamBinding`. A session bound to a team's lead is a
 * "team session"; a session with no binding is a "chief" session that can assign work to teams.
 */
import type { ThinkingLevel } from '../agent/thinking-levels.ts';

export interface TeamProfile {
  /** File stem under profiles/ (kebab-case, unique in the team). */
  id: string;
  name: string;
  role: string;
  description?: string;
  icon?: string;
  llmConnection?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  sources: string[];
  skills: string[];
  /** Markdown body of the profile file. */
  instructions: string;
  /** Absolute path of the profile file. */
  path: string;
}

export interface AgentTeam {
  /** Folder name under teams/ (kebab-case). */
  slug: string;
  name: string;
  description: string;
  icon?: string;
  /** Profile id of the lead. */
  lead: string;
  /** Markdown body of TEAM.md. */
  charter: string;
  /** Lead first, then members in file-name order. */
  profiles: TeamProfile[];
  /** Absolute path of the team folder. */
  path: string;
  /** Problems found while loading (missing lead, unknown connection, bad frontmatter...). */
  issues?: string[];
}

/** Editable fields of a profile (UI saves). `id` is fixed once created. */
export type TeamProfileUpdate = Partial<Omit<TeamProfile, 'id' | 'path'>>;

/** Editable fields of a team (UI saves). */
export type AgentTeamUpdate = Partial<Pick<AgentTeam, 'name' | 'description' | 'icon' | 'lead' | 'charter'>>;

/** Persisted on a session acting as a team profile. */
export interface SessionTeamBinding {
  teamSlug: string;
  profileId: string;
}

/**
 * Persisted on a session started by another session through the team tools (delegate_to_member,
 * assign_team, handover_to_team). The parent is `parentSessionId` on the session itself.
 */
export interface SessionDelegation {
  kind: 'member' | 'team' | 'handover';
  /** Short title of the assignment (shown in the activity strip). */
  title: string;
  /** The task text the session was given. */
  task: string;
  /**
   * running   — working on it (or waiting for its parent's reply and then working again)
   * delivered — finished a turn; its result was sent to the parent
   * failed    — ended with an error, timed out, or vanished (server restart, deleted) without a result
   * stopped   — stopped by the user or the parent
   */
  status: 'running' | 'delivered' | 'failed' | 'stopped';
  startedAt: number;
  updatedAt: number;
  /** Short result or failure summary (first part of the final reply, or the error). */
  summary?: string;
  /**
   * The last turn ended while background agents/workflows it launched were still running: the
   * result comes with the turn their completion starts. Status stays `running`; the watchdog
   * leaves the session alone while that work runs.
   */
  backgroundWorkPending?: boolean;
  /**
   * The outcome (status/summary) is recorded but the report to the parent is not handed over yet.
   * Persisted before the parent's message is admitted and cleared after, so a report a crash
   * interrupted is re-sent at startup (exactly once).
   */
  reportPending?: boolean;
  /**
   * Its report is recorded on the parent without starting a turn, for this reason: it was stopped
   * because the work it was part of was stopped or handed over (a cascade). Persisted with the stop,
   * so a report re-sent after a restart is held back exactly like at runtime.
   */
  deferReport?: string;
  /**
   * Set with `delivered` when this session handed its work over to another team (handover_to_team):
   * the team's name. Reports reaching it then are recorded without a turn, so it never sends a
   * second report to its own parent. Cleared when it runs again.
   */
  handedOverTo?: string;
  /**
   * How deep this delegation sits: a session a top-level (user-driven) session delegated to is 1,
   * what that one delegated to is 2, and so on. Missing on records written before the limit
   * existed: counted from the parent's delegation instead (see SessionManager.delegationDepth).
   */
  depth?: number;
  /**
   * Reports of this delegation admitted to its parent so far (each wakes the parent). Capped at
   * MAX_REPORT_ROUNDS: further reports are recorded without a turn, with a visible notice.
   */
  rounds?: number;
  /**
   * handover_to_team only: slugs of the teams this line of handovers has passed through, ending with
   * this session's team. A handover to a team already in it is refused, and so is a longer chain.
   */
  handoverChain?: string[];
}

/** For the creation popup and the editor: what profiles can use. */
export interface TeamSetupInfo {
  connections: Array<{ slug: string; name: string; providerType: string; models: string[]; defaultModel?: string; isDefault?: boolean }>;
  sources: Array<{ slug: string; name: string; type: string }>;
  skills: Array<{ slug: string; name: string; description: string }>;
}
