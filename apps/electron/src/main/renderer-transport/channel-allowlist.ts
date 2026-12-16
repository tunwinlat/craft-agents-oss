/**
 * Which RPC channels a renderer may use through its transport host.
 *
 * The preload builds `window.electronAPI` from CHANNEL_MAP, so those are the only channels a
 * legitimate renderer ever invokes or listens on. Anything else is refused: the bridge must
 * not become a way to call any server channel, or any IPC channel, with a string the renderer
 * chose. (The renderer can already call the same server channels through `electronAPI`; this
 * keeps the new main-process hop from widening that.)
 */

import { CHANNEL_MAP } from '../../transport/channel-map'

function channelsOfType(type: 'invoke' | 'listener'): ReadonlySet<string> {
  const channels = new Set<string>()
  for (const entry of Object.values(CHANNEL_MAP)) {
    if (entry.type === type) channels.add(entry.channel)
  }
  return channels
}

/** Channels `electronAPI` invokes. */
export const RPC_INVOKE_CHANNELS: ReadonlySet<string> = channelsOfType('invoke')

/** Channels `electronAPI` subscribes to (server pushes and `__transport:reconnected`). */
export const RPC_LISTEN_CHANNELS: ReadonlySet<string> = channelsOfType('listener')

/** Every channel whose availability the preload can ask about (`isChannelAvailable`). */
export const RPC_KNOWN_CHANNELS: readonly string[] = [...new Set([...RPC_INVOKE_CHANNELS, ...RPC_LISTEN_CHANNELS])]
