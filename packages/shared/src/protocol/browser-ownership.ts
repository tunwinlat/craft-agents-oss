import type { BrowserInstanceInfo } from './dto'

export type BrowserPaneOwnership = Pick<BrowserInstanceInfo, 'ownerSessionId' | 'boundSessionId'>

export function browserPaneSessionIds(pane: BrowserPaneOwnership | undefined): string[] {
  return Array.from(new Set([pane?.ownerSessionId, pane?.boundSessionId].filter((id): id is string => !!id)))
}

export function isRemoteBrowserOwner(id: string): boolean {
  return id.startsWith('remote:')
}

export function parseRemoteBrowserOwner(id: string): { scope: string; sessionId: string } | undefined {
  const match = /^remote:([a-f0-9]{64}):(.+)$/.exec(id)
  return match ? { scope: match[1]!, sessionId: match[2]! } : undefined
}
