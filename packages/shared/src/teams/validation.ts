/**
 * Agent Teams — validation
 *
 * validateTeam() checks a team folder for problems that would break or degrade team sessions.
 * Errors must be fixed; warnings are suggestions. Used by the `team_validate` agent tool.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { getTeamDir, isValidTeamSlug, loadTeam, TEAM_FILE } from './storage.ts';
import { getTeamSetupInfo, type TeamSetupInfoOptions } from './setup-info.ts';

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
  errors.push(...(team.issues ?? []));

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

  return result();
}
