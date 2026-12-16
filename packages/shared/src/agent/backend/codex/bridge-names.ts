/**
 * Names of the MCP bridge Muskeg Hub registers with Codex. Pure constants, so the event mapper can
 * use them without pulling in the socket server.
 */

/** Codex shows MCP server `muskeg` tool `x` as `mcp__muskeg__x`. */
export const MUSKEG_MCP_SERVER_NAME = 'muskeg';

/**
 * The bridge's name before the rename. Nothing registers it any more, so a `craft` server in a Codex
 * session is some other (user-configured) MCP server and gets no bridge privileges: no elicitation
 * accept, no bridge-call binding, no mapping onto Muskeg Hub tool names. Kept only to name that case.
 */
export const LEGACY_CRAFT_MCP_SERVER_NAME = 'craft';
