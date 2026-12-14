import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { join, resolve } from 'path'
import { DOCS, getDocUrl, type DocFeature } from '../doc-links.ts'
import { PROJECT_URL } from '../../branding.ts'

const REPO_ROOT = resolve(import.meta.dir, '../../../../..')
const BLOB_PREFIX = `${PROJECT_URL}/blob/main/`

/** GitHub's heading anchor: lower-case, spaces to dashes, punctuation dropped. */
function anchorsOf(markdown: string): Set<string> {
  const anchors = new Set<string>()
  for (const line of markdown.split('\n')) {
    const m = /^#{1,6}\s+(.*)$/.exec(line)
    if (m) anchors.add(m[1]!.trim().toLowerCase().replace(/[^\w\- ]/g, '').replace(/ /g, '-'))
  }
  return anchors
}

describe('doc links', () => {
  for (const feature of Object.keys(DOCS) as DocFeature[]) {
    it(`${feature} points at an existing file and heading in the project repo`, () => {
      const url = getDocUrl(feature)
      expect(url.startsWith(BLOB_PREFIX)).toBe(true)
      expect(url).not.toContain('thecraftagents.com')
      const [file, anchor] = url.slice(BLOB_PREFIX.length).split('#')
      const path = join(REPO_ROOT, file!)
      expect(existsSync(path)).toBe(true)
      if (anchor) expect(anchorsOf(readFileSync(path, 'utf8')).has(anchor)).toBe(true)
    })
  }
})
