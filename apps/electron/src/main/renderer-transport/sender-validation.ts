/**
 * Who may talk to a transport host.
 *
 * The host acts with the app's credentials (server token, shell, dialogs), so a message is
 * honoured only when it comes from the top-level frame of a webContents this app created as
 * a Craft window (a main window or the Crafty window). Frames inside such a page are refused:
 * Pages render untrusted HTML in iframes that run script (`allow-scripts`), and nothing
 * there may reach main.
 */

import type { IpcEventLike, WebContentsLike } from './types'

export type SenderCheck =
  | { ok: true; webContents: WebContentsLike }
  | { ok: false; reason: string }

export function validateRendererSender(
  event: IpcEventLike,
  isOwnedWebContents: (webContentsId: number) => boolean,
): SenderCheck {
  const sender = event?.sender
  if (!sender || typeof sender.id !== 'number') return { ok: false, reason: 'no sender' }

  let destroyed: boolean
  try {
    destroyed = sender.isDestroyed()
  } catch {
    return { ok: false, reason: 'sender is gone' }
  }
  if (destroyed) return { ok: false, reason: 'sender is destroyed' }

  if (!isOwnedWebContents(sender.id)) return { ok: false, reason: 'sender is not an app window' }

  const frame = event.senderFrame
  if (!frame) return { ok: false, reason: 'sender frame is gone' }
  try {
    if (frame.parent !== null && frame.parent !== undefined) return { ok: false, reason: 'sender is a sub-frame' }
    // Belt and braces: it has to be the frame the webContents reports as its top-level one
    const main = sender.mainFrame
    if (main && frame !== main && (frame.processId !== main.processId || frame.routingId !== main.routingId)) {
      return { ok: false, reason: 'sender is not the main frame' }
    }
  } catch {
    return { ok: false, reason: 'sender frame is gone' }
  }

  return { ok: true, webContents: sender }
}
