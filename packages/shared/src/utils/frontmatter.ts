/**
 * Safe front matter parsing for every markdown file the server reads (YAML only; never `---js`).
 * Implemented in session-tools-core, which shared depends on, so both can use one copy.
 */
export { parseFrontmatter, FrontmatterEngineError, type ParsedFrontmatter } from '@craft-agent/session-tools-core/frontmatter';
