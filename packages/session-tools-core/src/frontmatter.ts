/**
 * Safe front matter parsing.
 *
 * `gray-matter` picks its parser from the text after the opening `---`: `---js` / `---javascript`
 * select an engine that runs the block with `eval()` in the server process, and `---json` / custom
 * engines widen the surface further. Every markdown file we parse (workers, teams, skills, SKILL.md
 * validation) is plain data that agents and other users can write, so front matter must only ever be
 * YAML. This wrapper refuses any other engine (the file is an error or an issue, never code) and also
 * replaces the non-YAML engines with throwing stubs as defence in depth.
 */
import matter from 'gray-matter';

export class FrontmatterEngineError extends Error {
  constructor(language: string) {
    super(`front matter must be YAML (found a "${language}" block, which is not allowed)`);
    this.name = 'FrontmatterEngineError';
  }
}

export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  content: string;
}

function blocked(language: string) {
  const refuse = (): never => {
    throw new FrontmatterEngineError(language);
  };
  return { parse: refuse, stringify: refuse };
}

/** Parse `---` YAML front matter. Throws on invalid YAML and on any other engine (FrontmatterEngineError). */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const open = /^﻿?---([^\r\n]*)/.exec(raw);
  const language = open?.[1]?.trim().toLowerCase() ?? '';
  if (language && language !== 'yaml' && language !== 'yml') throw new FrontmatterEngineError(language);

  // An options object also stops gray-matter caching (its cache returns shared mutable objects).
  const parsed = matter(raw, {
    language: 'yaml',
    engines: {
      js: blocked('js'),
      javascript: blocked('javascript'),
      coffee: blocked('coffee'),
      coffeescript: blocked('coffee'),
      cson: blocked('cson'),
      json: blocked('json'),
      toml: blocked('toml'),
    },
  });
  const data = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
    ? { ...(parsed.data as Record<string, unknown>) }
    : {};
  return { data, content: parsed.content };
}
