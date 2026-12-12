import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { addProfile, hasTeams, saveTeam } from '../index.ts';
import { preloadedTeamTools } from '../../agent/session-scoped-tools.ts';

let root: string;

/** A team in an arbitrary field: preloading must not depend on what a team does. */
function makeTeam(slug: string, name: string, description: string) {
  saveTeam(root, slug, { name, description, lead: 'lead', charter: `# ${name}` });
  addProfile(root, slug, { id: 'lead', name: `${name} Lead`, role: 'Lead', instructions: 'Lead the team.' });
  addProfile(root, slug, { id: 'specialist', name: 'Specialist', role: 'Specialist', instructions: 'Do the work.' });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'teams-preload-test-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('hasTeams', () => {
  it('is false without a teams folder, an empty one, or folders without TEAM.md', () => {
    expect(hasTeams(root)).toBe(false);
    mkdirSync(join(root, 'teams', 'draft'), { recursive: true });
    mkdirSync(join(root, 'teams', 'Not A Slug'), { recursive: true });
    expect(hasTeams(root)).toBe(false);
  });

  it('is true once any team exists', () => {
    makeTeam('legal-review', 'Legal Review', 'Contracts and compliance');
    expect(hasTeams(root)).toBe(true);
  });
});

describe('preloadedTeamTools', () => {
  it('loads nothing when the workspace has no teams', () => {
    expect(preloadedTeamTools(root, {})).toEqual([]);
    expect(preloadedTeamTools(root, null)).toEqual([]);
  });

  it('loads assign_team for a chief session, whatever the teams cover', () => {
    makeTeam('finance', 'Finance', 'Budgets, forecasts and reporting');
    makeTeam('field-research', 'Field Research', 'Interviews and surveys');
    expect(preloadedTeamTools(root, {})).toEqual(['assign_team', 'check_delegations']);
  });

  it('loads delegate_to_member for a team lead and nothing for a member', () => {
    makeTeam('finance', 'Finance', 'Budgets, forecasts and reporting');
    expect(preloadedTeamTools(root, { team: { teamSlug: 'finance', profileId: 'lead' } })).toEqual(['delegate_to_member', 'check_delegations']);
    expect(preloadedTeamTools(root, { team: { teamSlug: 'finance', profileId: 'specialist' } })).toEqual([]);
    expect(preloadedTeamTools(root, { team: { teamSlug: 'gone', profileId: 'lead' } })).toEqual([]);
  });

  it('loads nothing for hidden or automation-triggered sessions (they get no team context)', () => {
    makeTeam('finance', 'Finance', 'Budgets, forecasts and reporting');
    expect(preloadedTeamTools(root, { hidden: true })).toEqual([]);
    expect(preloadedTeamTools(root, { triggeredBy: { automationId: 'a' } })).toEqual([]);
  });
});
