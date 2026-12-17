/**
 * Project slugs come from clients, agents and hand-edited config.json: none may leave `projects/`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  appendProjectMemoryEntry,
  createProject,
  deleteProject,
  deleteProjectAsset,
  isValidProjectSlug,
  listProjectAssets,
  loadProject,
  loadProjectById,
  loadProjectConfig,
  loadProjectMemory,
  loadWorkspaceProjects,
  projectExists,
  updateProject,
  uploadProjectAsset,
} from '../index.ts';

let temp: string;
let wsA: string;
let wsB: string;
let secret: string;

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'project-slugs-'));
  wsA = join(temp, 'wsA');
  wsB = join(temp, 'wsB');
  createProject(wsA, { name: 'Mine' });
  secret = createProject(wsB, { name: 'Secret', details: 'other workspace details' }).slug;
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

const TRAVERSAL = ['../../wsB/projects/secret', '../wsB', '..', '.', '', 'a/b', 'a\\b', 'Secret', 'x y', 'a\0b', '-lead', '.hidden', '/abs'];

describe('project slug validation', () => {
  it('accepts what generateProjectSlug produces and nothing path-like', () => {
    for (const ok of ['mine', 'a', 'my-project-2', '0day']) expect(isValidProjectSlug(ok)).toBe(true);
    for (const bad of [...TRAVERSAL, undefined, null, 5, 'x'.repeat(81)]) expect(isValidProjectSlug(bad)).toBe(false);
  });

  it('loadProject and loadProjectConfig find nothing for a traversal slug, instead of another workspace\'s project', () => {
    // Control: the target exists and is reachable by its real path
    expect(loadProject(wsB, secret)?.config.details).toBe('other workspace details');
    for (const slug of TRAVERSAL) {
      expect(loadProject(wsA, slug)).toBeNull();
      expect(loadProjectConfig(wsA, slug)).toBeNull();
      expect(projectExists(wsA, slug)).toBe(false);
    }
    expect(loadProject(wsA, `../../wsB/projects/${secret}`)).toBeNull();
  });

  it('updateProject, deleteProject, memory and asset functions refuse a traversal slug and touch nothing', () => {
    const evil = `../../wsB/projects/${secret}`;
    expect(() => updateProject(wsA, evil, { name: 'pwned' })).toThrow(/Invalid project slug|not found/);
    expect(() => deleteProject(wsA, evil)).toThrow(/Invalid project slug/);
    expect(() => appendProjectMemoryEntry(wsA, evil, 'h', 'note')).toThrow(/Invalid project slug/);
    expect(() => loadProjectMemory(wsA, evil)).toThrow(/Invalid project slug/);
    expect(() => listProjectAssets(wsA, evil)).toThrow();
    expect(() => uploadProjectAsset(wsA, evil, { filename: 'x.txt', text: 'x' } as never)).toThrow();
    expect(() => deleteProjectAsset(wsA, evil, 'x.txt')).toThrow();
    const intact = loadProject(wsB, secret)!;
    expect(intact.config.name).toBe('Secret');
    expect(existsSync(join(wsB, 'projects', secret, 'MEMORY.md'))).toBe(false);
    expect(existsSync(join(wsB, 'projects', secret, 'assets', 'x.txt'))).toBe(false);
  });

  it('the folder name is authoritative over the slug inside config.json', () => {
    const folder = join(wsA, 'projects', 'evil');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'config.json'), JSON.stringify({ id: 'proj_evil', slug: '../../escape', name: 'Evil', createdAt: 1, updatedAt: 1 }));
    const loaded = loadProjectById(wsA, 'proj_evil')!;
    expect(loaded.config.slug).toBe('evil');
    expect(loaded.folderPath).toBe(folder);
    // Writes through the loaded slug stay inside the folder
    appendProjectMemoryEntry(wsA, loaded.config.slug, 'h', 'note');
    expect(readFileSync(join(folder, 'MEMORY.md'), 'utf-8')).toContain('note');
    expect(existsSync(join(temp, 'escape'))).toBe(false);
    updateProject(wsA, 'evil', { description: 'd' });
    expect(JSON.parse(readFileSync(join(folder, 'config.json'), 'utf-8')).slug).toBe('evil');
  });

  it('loadWorkspaceProjects skips folders that are not plain slugs', () => {
    mkdirSync(join(wsA, 'projects', 'Not A Slug'), { recursive: true });
    writeFileSync(join(wsA, 'projects', 'Not A Slug', 'config.json'), JSON.stringify({ id: 'proj_x', slug: 'x', name: 'X', createdAt: 1, updatedAt: 1 }));
    expect(loadWorkspaceProjects(wsA).map(p => p.config.slug)).toEqual(['mine']);
  });
});
