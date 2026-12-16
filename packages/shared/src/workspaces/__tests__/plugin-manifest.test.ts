import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensurePluginManifest } from '../storage.ts';
import { extractWorkspaceSlug, readPluginName } from '../../utils/workspace.ts';
import { qualifySkillName } from '../../agent/core/pre-tool-use.ts';

const dirs: string[] = [];
function tempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-manifest-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('ensurePluginManifest', () => {
  it('names the manifest of a new workspace muskeg-workspace-<slug>', () => {
    const ws = tempWorkspace();
    ensurePluginManifest(ws, 'My Workspace!');
    expect(readPluginName(ws)).toBe('muskeg-workspace-my-workspace-');
    expect(extractWorkspaceSlug(ws, 'fallback')).toBe('muskeg-workspace-my-workspace-');
  });

  it('leaves an existing craft-workspace-* manifest untouched and keeps using its name', () => {
    const ws = tempWorkspace();
    mkdirSync(join(ws, '.claude-plugin'));
    const manifestPath = join(ws, '.claude-plugin', 'plugin.json');
    const legacy = JSON.stringify({ name: 'craft-workspace-default', version: '1.0.0' });
    writeFileSync(manifestPath, legacy);

    ensurePluginManifest(ws, 'Default');

    expect(readFileSync(manifestPath, 'utf-8')).toBe(legacy);
    expect(extractWorkspaceSlug(ws, 'fallback')).toBe('craft-workspace-default');
  });

  it('qualifies skills for a workspace with a legacy manifest name', () => {
    const ws = tempWorkspace();
    mkdirSync(join(ws, 'skills', 'commit'), { recursive: true });
    writeFileSync(join(ws, 'skills', 'commit', 'SKILL.md'), '---\nname: commit\n---\n');

    const result = qualifySkillName({ skill: 'commit' }, 'craft-workspace-default', ws);

    expect(result.input.skill).toBe('craft-workspace-default:commit');
  });

  it('does not rewrite a legacy qualifier that is already correct', () => {
    const ws = tempWorkspace();
    mkdirSync(join(ws, 'skills', 'commit'), { recursive: true });
    writeFileSync(join(ws, 'skills', 'commit', 'SKILL.md'), '---\nname: commit\n---\n');

    const result = qualifySkillName({ skill: 'craft-workspace-default:commit' }, 'craft-workspace-default', ws);

    expect(result.modified).toBe(false);
  });
});
