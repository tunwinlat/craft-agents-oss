/**
 * Regression: the bridge snippet shipped in pages.md must keep working under the Claude
 * artifact shim. The shim dispatches synthetic MessageEvents whose `source` is null, so a
 * strict `event.source !== window.parent` check in the snippet renders nothing there.
 */
import { describe, it, expect } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildClaudeArtifactHtml } from './claude-artifact.ts';

const PAGES_MD = join(resolve(import.meta.dir, '../../../..'), 'apps/electron/resources/docs/pages.md');

function extractSnippet(md: string): string {
  const m = md.match(/### Bridge snippet[\s\S]*?```html\n<script>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('bridge snippet not found in pages.md');
  return m[1]!;
}

/** `withShim` runs the Claude artifact shim first (it replaces window.parent); without it the page sees a plain host. */
function setup(snippet: string, withShim = true) {
  const html = buildClaudeArtifactHtml(
    '<html><head></head><body></body></html>',
    { slug: 's', kind: 'live' } as any,
    { version: 1, kv: { a: 1 } } as any,
  );
  const shim = html.match(/<script data-craft-artifact-bridge>([\s\S]*?)<\/script>/)?.[1];
  if (!shim) throw new Error('artifact shim not found');

  const target = new EventTarget();
  const parent = { postMessage() {} };
  const win: any = {
    parent,
    addEventListener: target.addEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    open() {},
  };
  const body =
    snippet.replace('// ... update the DOM ...', 'window.__rendered = (window.__rendered || 0) + 1;') +
    '\nfunction handleGrants() {}\nfunction handleActionResult() {}\n';
  const ctx: any = { window: win, MessageEvent, setTimeout, Object, console };
  if (withShim) runInNewContext(shim, ctx);
  runInNewContext(body, ctx);
  return { win, target, parent };
}

describe('pages.md bridge snippet', () => {
  const snippet = extractSnippet(readFileSync(PAGES_MD, 'utf-8'));

  it('renders under the Claude artifact shim (synthetic events have a null source)', async () => {
    expect(new MessageEvent('message', { data: 1 }).source).toBeNull();
    const { win, target } = setup(snippet);
    target.dispatchEvent(new Event('load'));
    await new Promise((r) => setTimeout(r, 30));
    expect(win.__rendered ?? 0).toBeGreaterThan(0);
  });

  it('still ignores messages from another frame', () => {
    const { win, target } = setup(snippet, false);
    const other = { postMessage() {} };
    const evt = new MessageEvent('message', {
      data: { protocol: 'muskeg-pages/v1', type: 'init', payload: { nonce: 'n', snapshot: { version: 1 }, grants: [] } },
    });
    Object.defineProperty(evt, 'source', { value: other });
    target.dispatchEvent(evt);
    expect(win.__rendered ?? 0).toBe(0);
  });

  it('accepts both protocol names from the parent', () => {
    for (const protocol of ['muskeg-pages/v1', 'craft-pages/v1']) {
      const { win, target, parent } = setup(snippet, false);
      const evt = new MessageEvent('message', {
        data: { protocol, type: 'init', payload: { nonce: 'n', snapshot: { version: 1 }, grants: [] } },
      });
      Object.defineProperty(evt, 'source', { value: parent });
      target.dispatchEvent(evt);
      expect({ protocol, rendered: win.__rendered ?? 0 }).toEqual({ protocol, rendered: 1 });
    }
  });
});
