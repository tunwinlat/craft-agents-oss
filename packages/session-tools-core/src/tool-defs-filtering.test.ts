import { describe, it, expect } from 'bun:test';
import {
  SESSION_TOOL_DEFS,
  getSessionToolDefs,
  getSessionToolNames,
  getSessionToolRegistry,
  getSessionSafeAllowedToolNames,
  getSessionSafeBlockedToolNames,
  getToolDefsAsJsonSchema,
  CODING_PROFILE_TOOLS,
  CODING_ONLY_TOOLS,
} from './tool-defs.ts';

describe('session tool filtering helpers', () => {
  it('excludes developer feedback tool when includeDeveloperFeedback is false', () => {
    const defs = getSessionToolDefs({ includeDeveloperFeedback: false });
    const names = defs.map(d => d.name);

    expect(names.includes('send_developer_feedback')).toBe(false);
  });

  it('includes developer feedback tool when includeDeveloperFeedback is true', () => {
    const defs = getSessionToolDefs({ includeDeveloperFeedback: true });
    const names = defs.map(d => d.name);

    expect(names.includes('send_developer_feedback')).toBe(true);
  });

  it('hides the decide tool unless includeDecide is true', () => {
    expect(getSessionToolDefs().some(d => d.name === 'decide')).toBe(false);
    expect(getSessionToolDefs({ includeDeveloperFeedback: true }).some(d => d.name === 'decide')).toBe(false);
    expect(getSessionToolDefs({ includeDecide: false }).some(d => d.name === 'decide')).toBe(false);
    expect(getSessionToolDefs({ includeDecide: true }).some(d => d.name === 'decide')).toBe(true);
    expect(getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).some(d => d.name === 'mcp__session__decide')).toBe(false);
    expect(getToolDefsAsJsonSchema({ prefix: 'mcp__session__', includeDecide: true }).some(d => d.name === 'mcp__session__decide')).toBe(true);
    // Unfiltered constants still know the tool so backends can execute it once advertised.
    expect(SESSION_TOOL_DEFS.some(d => d.name === 'decide' && d.executionMode === 'registry' && d.readOnly === true)).toBe(true);
  });

  it('name set and registry stay aligned for filtered output', () => {
    const names = getSessionToolNames({ includeDeveloperFeedback: false });
    const registry = getSessionToolRegistry({ includeDeveloperFeedback: false });

    expect(registry.has('send_developer_feedback')).toBe(false);
    expect(names.has('send_developer_feedback')).toBe(false);

    for (const name of names) {
      expect(registry.has(name)).toBe(true);
    }
  });

  it('json schema conversion respects includeDeveloperFeedback filter', () => {
    const defs = getToolDefsAsJsonSchema({ includeDeveloperFeedback: false });
    const names = defs.map(d => d.name);

    expect(names.includes('send_developer_feedback')).toBe(false);
  });

  it('all canonical session tools declare safeMode metadata', () => {
    for (const def of SESSION_TOOL_DEFS) {
      expect(def.safeMode === 'allow' || def.safeMode === 'block').toBe(true);
    }
  });

  it('safe-mode helper sets classify expected tools', () => {
    const allowed = getSessionSafeAllowedToolNames();
    const blocked = getSessionSafeBlockedToolNames();

    expect(allowed.has('send_developer_feedback')).toBe(true);
    expect(allowed.has('call_llm')).toBe(true);
    expect(allowed.has('browser_tool')).toBe(true);
    expect(allowed.has('script_sandbox')).toBe(true);
    // decide only reads and judges; Explore-safe once it is advertised
    expect(getSessionSafeAllowedToolNames({ includeDecide: true }).has('decide')).toBe(true);

    expect(blocked.has('source_oauth_trigger')).toBe(true);
    expect(blocked.has('source_credential_prompt')).toBe(true);
    expect(blocked.has('spawn_session')).toBe(true);
    // Writes the project's MEMORY.md
    expect(blocked.has('project_memory_append')).toBe(true);
    // Replaces the project's STATE.md (orchestrator only)
    expect(blocked.has('project_state_update')).toBe(true);

    // Pages: reads are Explore-safe, mutations are not
    expect(allowed.has('list_pages')).toBe(true);
    expect(allowed.has('get_page')).toBe(true);
    expect(blocked.has('create_page')).toBe(true);
    expect(blocked.has('update_page')).toBe(true);
    expect(blocked.has('write_page_data')).toBe(true);
    expect(blocked.has('delete_page')).toBe(true);
  });

  it('MCP source resource and prompt tools are read-only and Explore-safe', () => {
    const allowed = getSessionSafeAllowedToolNames({ prefix: 'mcp__session__' });
    for (const name of ['source_list_resources', 'source_read_resource', 'source_list_prompts', 'source_get_prompt']) {
      expect(allowed.has(`mcp__session__${name}`)).toBe(true);
      expect(SESSION_TOOL_DEFS.some(d => d.name === name && d.executionMode === 'registry' && d.readOnly === true)).toBe(true);
    }
  });

  it('safe-mode helpers support MCP prefixing', () => {
    const allowedPrefixed = getSessionSafeAllowedToolNames({ prefix: 'mcp__session__' });
    const blockedPrefixed = getSessionSafeBlockedToolNames({ prefix: 'mcp__session__' });

    expect(allowedPrefixed.has('mcp__session__send_developer_feedback')).toBe(true);
    expect(allowedPrefixed.has('mcp__session__call_llm')).toBe(true);
    expect(allowedPrefixed.has('mcp__session__script_sandbox')).toBe(true);
    expect(blockedPrefixed.has('mcp__session__source_oauth_trigger')).toBe(true);
    expect(blockedPrefixed.has('mcp__session__spawn_session')).toBe(true);
  });

  describe('agent profile', () => {
    const names = (options?: Parameters<typeof getSessionToolDefs>[0]) => getSessionToolDefs(options).map(d => d.name);

    it('default profile: every tool except the Coding-only PR tools', () => {
      expect(names({ profile: 'default' })).toEqual(names());
      expect(names({ profile: 'default', includeDecide: true })).toEqual(names({ includeDecide: true }));
      expect(names({ includeDecide: true, includeMedia: true })).toEqual(SESSION_TOOL_DEFS.map(d => d.name).filter(name => !CODING_ONLY_TOOLS.has(name)));
      expect([...CODING_ONLY_TOOLS]).toEqual(['pr_status', 'pr_bind', 'pr_unbind', 'pr_set_auto_merge']);
      for (const name of CODING_ONLY_TOOLS) {
        expect(names()).not.toContain(name);
        expect(CODING_PROFILE_TOOLS[name]).toBe('always'); // offered in every Coding session instead
      }
    });

    it('keeps only the always-on coding tools in a bare coding session', () => {
      const pages = ['list_pages', 'get_page', 'create_page', 'update_page', 'write_page_data', 'delete_page'];
      const prTools = ['pr_status', 'pr_bind', 'pr_unbind', 'pr_set_auto_merge'];
      expect(names({ profile: 'coding' })).toEqual([
        'SubmitPlan', 'mermaid_validate', 'source_test', 'transform_data', 'send_developer_feedback', 'call_llm', 'spawn_session',
        'browser_tool', 'set_session_labels', 'set_session_status', ...pages, ...prTools, 'get_session_info', 'list_sessions',
        'list_background_tasks', 'send_agent_message',
      ]);
      expect(names({ profile: 'coding', includeDeveloperFeedback: false })).toEqual(names({ profile: 'coding' }).filter(name => name !== 'send_developer_feedback'));
    });

    it('keeps the browser behind its setting', () => {
      expect(names({ profile: 'coding', includeBrowser: false })).not.toContain('browser_tool');
      expect(names({ profile: 'coding', includeBrowser: false })).toContain('create_page');
    });

    it('adds the other source tools only with enabled sources, project memory only with a project', () => {
      const withSources = names({ profile: 'coding', hasEnabledSources: true });
      expect(withSources).toContain('source_oauth_trigger');
      expect(withSources).toContain('source_list_resources');
      expect(withSources).not.toContain('project_memory_append');

      const withProject = names({ profile: 'coding', hasProject: true });
      expect(withProject).toContain('project_memory_append');
      // The orchestrator's ledger tool is not part of the coding profile (team tools aren't either)
      expect(withProject).not.toContain('project_state_update');
      expect(withSources).not.toContain('project_state_update');
      expect(withProject).not.toContain('source_oauth_trigger');
      // source_test loads a source enabled after the session's tools were fixed, so it can't wait for one
      expect(withProject).toContain('source_test');
    });

    it('keeps the tools a spawned session reports back with (craft-agents-oss#1180)', () => {
      // A worktreePath child is a Coding session: it sets needs-review and messages its parent (found
      // through get_session_info's parentSessionId). Not gated on having a parent: any Coding session
      // can be messaged and must be able to answer.
      for (const options of [{}, { hasEnabledSources: true, hasProject: true }]) {
        const coding = names({ profile: 'coding', ...options });
        for (const tool of ['get_session_info', 'set_session_status', 'set_session_labels', 'send_agent_message']) {
          expect(coding).toContain(tool);
          expect(CODING_PROFILE_TOOLS[tool]).toBe('always');
        }
      }
    });

    it('drops desktop-workflow tools even when their own flags are on', () => {
      const coding = names({ profile: 'coding', includeDecide: true, includeBrowser: true, hasEnabledSources: true, hasProject: true });
      for (const dropped of ['archive_session', 'create_task', 'list_messaging_channels', 'unbind_messaging_channel', 'decide', 'update_user_preferences', 'render_template', 'script_sandbox', 'config_validate']) {
        expect(coding).not.toContain(dropped);
      }
      expect(coding.every(name => name in CODING_PROFILE_TOOLS)).toBe(true);
    });

    it('lists only tools that exist in the registry', () => {
      const registered = new Set(SESSION_TOOL_DEFS.map(d => d.name));
      expect(Object.keys(CODING_PROFILE_TOOLS).filter(name => !registered.has(name))).toEqual([]);
    });

    it('applies the same filter to the JSON Schema view (Pi)', () => {
      const pi = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', profile: 'coding' }).map(d => d.name);
      expect(pi).toEqual(names({ profile: 'coding' }).map(name => `mcp__session__${name}`));
    });
  });

  it('hides browser_tool when includeBrowser is false', () => {
    expect(getSessionToolDefs().some(d => d.name === 'browser_tool')).toBe(true);
    expect(getSessionToolDefs({ includeBrowser: false }).some(d => d.name === 'browser_tool')).toBe(false);
  });
});

describe('media tools', () => {
  it('are offered only when a connection has media models', () => {
    const names = (includeMedia: boolean) => getSessionToolDefs({ includeMedia }).map(d => d.name);
    for (const tool of ['list_media_models', 'generate_image', 'edit_image', 'generate_video']) {
      expect(names(false)).not.toContain(tool);
      expect(names(true)).toContain(tool);
    }
  });
});

describe('projects tools', () => {
  const defOf = (name: string) => SESSION_TOOL_DEFS.find(d => d.name === name)!;
  const names = (options?: Parameters<typeof getSessionToolDefs>[0]) => getSessionToolDefs(options).map(d => d.name);

  it('create_project is a registry tool, blocked in Explore, and only in the default profile', () => {
    expect(defOf('create_project')).toMatchObject({ executionMode: 'registry', safeMode: 'block' });
    expect(defOf('create_project').readOnly).toBeUndefined();
    expect(getSessionSafeBlockedToolNames().has('create_project')).toBe(true);
    expect(getSessionSafeBlockedToolNames({ prefix: 'mcp__session__' }).has('mcp__session__create_project')).toBe(true);
    expect(getSessionSafeAllowedToolNames().has('create_project')).toBe(false);
    expect(names()).toContain('create_project');
    expect(CODING_PROFILE_TOOLS.create_project).toBeUndefined();
    expect(names({ profile: 'coding', hasProject: true, hasEnabledSources: true })).not.toContain('create_project');
  });

  it('create_project input is bounded and offers no permission or first-message field', () => {
    const schema = defOf('create_project').inputSchema;
    const ok = { name: 'Atlas', mode: 'orchestration', workingDirectory: '~/src/atlas', contextFiles: [{ filename: 'a.md', content: 'x' }], color: '#336699' };
    expect(schema.safeParse(ok).success).toBe(true);
    for (const bad of [
      { name: '' }, { name: 'x'.repeat(81) }, { name: 'A', mode: 'swarm' }, { name: 'A', color: 'red' },
      { name: 'A', description: 'x'.repeat(501) }, { name: 'A', details: 'x'.repeat(8001) }, { name: 'A', initialMemory: 'x'.repeat(4001) },
      { name: 'A', contextFiles: Array.from({ length: 11 }, () => ({ filename: 'a', content: '' })) },
      { name: 'A', contextFiles: [{ filename: 'a', content: 'x'.repeat(200_001) }] },
    ]) {
      expect(schema.safeParse(bad).success).toBe(false);
    }
    const json = getToolDefsAsJsonSchema().find(d => d.name === 'create_project')!;
    const properties = Object.keys((json.inputSchema as { properties: Record<string, unknown> }).properties).sort();
    expect(properties).toEqual(['color', 'contextFiles', 'createWorkingDirectory', 'description', 'details', 'initialMemory', 'mode', 'name', 'workingDirectory']);
  });

  it('list_sessions takes project and parentSessionId; read_session bounds maxCharsPerMessage', () => {
    const list = defOf('list_sessions').inputSchema;
    expect(list.safeParse({ project: 'atlas', parentSessionId: 'abc' }).success).toBe(true);
    expect(list.safeParse({ project: 5 }).success).toBe(false);
    expect(defOf('list_sessions').description).toContain('projectSessionsHidden');
    const read = defOf('read_session').inputSchema;
    expect(read.safeParse({ sessionId: 's', maxCharsPerMessage: 1500 }).success).toBe(true);
    expect(read.safeParse({ sessionId: 's', maxCharsPerMessage: 10 }).success).toBe(false);
    expect(read.safeParse({ sessionId: 's', maxCharsPerMessage: 100_000 }).success).toBe(false);
  });
});
