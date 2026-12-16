/**
 * Publishing and sharing are the user's action (#71). The agent's page tools
 * (session-tools-core handlers → server-core tool callbacks) may delete a
 * page, which unpublishes it, but must never upload: no publish, republish,
 * password change or session share. The server also refuses uploads while
 * sharing is off; this guards against a tool path being added later.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO = join(import.meta.dir, '../../../../..')
const AGENT_REACHABLE = [
  'packages/server-core/src/pages/tool-callbacks.ts',
  'packages/session-tools-core/src/handlers/pages.ts',
  'packages/shared/src/agent/session-self-management-bindings.ts',
]
const UPLOAD_CALLS = [/\.publish\s*\(/, /\.setPassword\s*\(/, /shareToViewer/, /updateShare/, /pages:publish/, /PUBLISH_CLAUDE_ARTIFACT|publishPageAsClaudeArtifact/]

describe('agent page/session tools never upload', () => {
  for (const rel of AGENT_REACHABLE) {
    it(`${rel} has no publish or share call`, () => {
      // A missing file fails the test: update this list when the tool wiring moves
      const source = readFileSync(join(REPO, rel), 'utf-8')
      for (const pattern of UPLOAD_CALLS) expect(source).not.toMatch(pattern)
    })
  }
})
