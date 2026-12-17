/**
 * Agent Teams — validation
 *
 * validateTeam() checks a team folder for problems that would break or degrade team sessions.
 * Errors must be fixed; warnings are suggestions. Used by the `team_validate` agent tool.
 */

import { existsSync, lstatSync } from 'fs';
import { join } from 'path';
import { getTeamDir, isValidTeamSlug, loadTeam, TEAM_FILE } from './storage.ts';
import { getTeamSetupInfo, getConnectionModelIds, type TeamSetupInfoOptions } from './setup-info.ts';
import { getLlmConnections } from '../config/storage.ts';
import type { LlmConnection } from '../config/llm-connections.ts';
import { lexicalSimilarity } from './workers-duplicate.ts';
import { resolveWorkerModel } from './workers-tier.ts';
import {
  WORKERS_CLAMPED_SUFFIX,
  WORKERS_DIR_NAME,
  WORKER_LIMITS,
  listTeamWorkers,
  readWorkerStats,
} from './workers-storage.ts';
import type { AgentTeam } from './types.ts';

export interface TeamValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export type ValidateTeamOptions = TeamSetupInfoOptions;

export function validateTeam(workspaceRoot: string, slug: string, options: ValidateTeamOptions = {}): TeamValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const result = () => ({ valid: errors.length === 0, errors, warnings });

  if (!isValidTeamSlug(slug)) {
    errors.push(`Invalid team slug "${String(slug)}" (use lowercase letters, digits and hyphens)`);
    return result();
  }
  const team = loadTeam(workspaceRoot, slug);
  if (!team) {
    errors.push(`Team "${slug}" not found (expected folder teams/${slug}/)`);
    return result();
  }

  // Structural problems found while loading (missing TEAM.md/name/lead, missing lead profile,
  // unparseable frontmatter, invalid thinkingLevel, missing profile name/role, bad file names).
  // Clamped worker caps are warnings (the value in force is already safe); everything else is an error.
  for (const issue of team.issues ?? []) {
    if (issue.endsWith(WORKERS_CLAMPED_SUFFIX)) warnings.push(issue);
    else errors.push(issue);
  }

  const hasTeamFile = existsSync(join(getTeamDir(workspaceRoot, slug), TEAM_FILE));
  if (hasTeamFile && !team.description) errors.push(`${TEAM_FILE}: missing "description"`);
  if (hasTeamFile && !team.charter) warnings.push(`${TEAM_FILE}: empty charter (body) — describe the mission, workflow and hand-off norms`);

  const members = team.profiles.filter(p => p.id !== team.lead);
  if (members.length === 0) warnings.push('Team has no members besides the lead');

  const info = getTeamSetupInfo(workspaceRoot, options);
  const connections = new Map(info.connections.map(c => [c.slug, c]));
  const defaultConnection = info.connections.find(c => c.isDefault);
  const sourceSlugs = new Set(info.sources.map(s => s.slug));
  const skillSlugs = new Set(info.skills.map(s => s.slug));

  for (const profile of team.profiles) {
    const where = `profiles/${profile.id}.md`;
    if (!profile.instructions.trim()) errors.push(`${where}: instructions (body) are empty`);
    if (!profile.description) warnings.push(`${where}: missing "description" (used for delegation)`);

    let connection = defaultConnection;
    if (profile.llmConnection) {
      connection = connections.get(profile.llmConnection);
      if (!connection) {
        const known = info.connections.map(c => c.slug).join(', ') || 'none configured';
        errors.push(`${where}: unknown llmConnection "${profile.llmConnection}" (available: ${known})`);
      }
    }
    if (profile.model && connection && connection.models.length > 0 && !connection.models.includes(profile.model)) {
      warnings.push(`${where}: model "${profile.model}" is not listed on connection "${connection.slug}" (available: ${connection.models.join(', ')})`);
    }

    for (const source of profile.sources) {
      if (!sourceSlugs.has(source)) warnings.push(`${where}: source "${source}" does not exist in this workspace`);
    }
    for (const skill of profile.skills) {
      if (!skillSlugs.has(skill)) warnings.push(`${where}: skill "${skill}" does not exist`);
    }
  }

  validateWorkers(workspaceRoot, team, {
    connections: options.connections ?? safeConnections(),
    defaultConnection: defaultConnection?.slug,
    sourceSlugs,
  }, errors, warnings);

  return result();
}

function safeConnections(): LlmConnection[] {
  try {
    return getLlmConnections();
  } catch {
    return [];
  }
}

function folderExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export interface WorkersValidationContext {
  connections: LlmConnection[];
  defaultConnection?: string;
  sourceSlugs: ReadonlySet<string>;
}

/**
 * Team workers checks (design §4.4, adapted for Auto/Assigned models and the tier rule). Runs when the
 * `workers:` block is present or a workers/ folder exists. Appends to `errors` / `warnings`.
 */
export function validateWorkers(
  workspaceRoot: string,
  team: AgentTeam,
  ctx: WorkersValidationContext,
  errors: string[],
  warnings: string[],
): void {
  const teamDir = getTeamDir(workspaceRoot, team.slug);
  const hasFolder = folderExists(join(teamDir, WORKERS_DIR_NAME));
  const config = team.workers;
  if (!config && !hasFolder) return;

  const { byMember, issues } = listTeamWorkers(workspaceRoot, team.slug);
  // Unparseable / refused (symlink, hard link, outside the team) files, owner mismatch, missing fields, bad enums.
  for (const issue of issues) errors.push(issue);

  const totalFiles = Object.values(byMember).reduce((n, list) => n + list.length, 0);
  if (!config?.enabled && (totalFiles > 0 || issues.length > 0)) {
    warnings.push(`workers/: this team has worker files but workers are ${config ? 'disabled' : 'not enabled'} in ${TEAM_FILE}; they are kept but cannot be used`);
  }

  if (config?.model.mode === 'assigned') {
    const { connection, model } = config.model;
    const conn = ctx.connections.find(c => c.slug === connection);
    if (!conn) {
      errors.push(`${TEAM_FILE}: workers.model uses unknown connection "${connection}" (available: ${ctx.connections.map(c => c.slug).join(', ') || 'none configured'})`);
    } else {
      const ids = getConnectionModelIds(conn);
      if (ids.length > 0 && !ids.includes(model)) {
        warnings.push(`${TEAM_FILE}: workers.model "${model}" is not listed on connection "${connection}" (available: ${ids.join(', ')})`);
      }
    }
  }

  // The tier rule, per member profile, against the model it is configured with. Live sessions may differ.
  if (config?.enabled) {
    for (const profile of team.profiles) {
      if (profile.id === team.lead) continue;
      const check = resolveWorkerModel({
        config,
        member: { connection: profile.llmConnection, model: profile.model },
        connections: ctx.connections,
        defaultConnection: ctx.defaultConnection,
      });
      if (!check.ok) {
        warnings.push(`profiles/${profile.id}.md: cannot use workers: ${check.message}`);
      }
    }
  }

  const profiles = new Map(team.profiles.map(p => [p.id, p]));
  for (const [memberId, workers] of Object.entries(byMember)) {
    const owner = profiles.get(memberId);
    const active = workers.filter(w => w.status === 'active');
    const where = `workers/${memberId}`;

    if (active.length > 0) {
      if (!owner) errors.push(`${where}: ${active.length} active worker(s) but "${memberId}" is not a member of this team (archive or delete them)`);
      else if (memberId === team.lead) errors.push(`${where}: the team lead cannot own workers (only members can); archive or delete them`);
    }
    const archived = workers.filter(w => w.status === 'archived');
    if (!owner && archived.length > 0) {
      warnings.push(`${where}: ${archived.length} archived worker(s) whose owner "${memberId}" no longer exists`);
    }

    if (config && active.length > config.maxPerMember) {
      warnings.push(`${where}: ${active.length} active workers, above maxPerMember (${config.maxPerMember}); no new ones can be created until some are archived`);
    }

    for (const w of workers) {
      const file = `${where}/${w.id}.md`;
      if (w.name.length > WORKER_LIMITS.name) warnings.push(`${file}: name is longer than ${WORKER_LIMITS.name} characters`);
      if (w.scope.length > WORKER_LIMITS.scope) warnings.push(`${file}: scope is longer than ${WORKER_LIMITS.scope} characters`);
      if (w.instructions.length > WORKER_LIMITS.instructions) warnings.push(`${file}: instructions are longer than ${WORKER_LIMITS.instructions} characters`);
      if (owner) {
        const extra = w.sources.filter(s => !owner.sources.includes(s));
        if (extra.length > 0) {
          warnings.push(`${file}: sources ${extra.map(s => `"${s}"`).join(', ')} are not among ${owner.name}'s sources; they are dropped at every start`);
        }
      }
      for (const s of w.sources) {
        if (!ctx.sourceSlugs.has(s)) warnings.push(`${file}: source "${s}" does not exist in this workspace`);
      }
    }

    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        const a = active[i]!;
        const b = active[j]!;
        if (lexicalSimilarity(a, b) >= 0.8) {
          warnings.push(`${where}: workers "${a.id}" and "${b.id}" have nearly the same scope; consider merging them`);
        }
      }
    }

    if (readWorkerStats(workspaceRoot, team.slug, memberId).corrupt) {
      warnings.push(`${where}/.stats.json: unreadable, missing the expected format or a symlink; usage statistics read as zero (delete the file to reset)`);
    }
  }
}
