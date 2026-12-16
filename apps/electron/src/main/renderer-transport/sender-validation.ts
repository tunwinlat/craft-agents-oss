/**
 * Who may talk to a transport host.
 *
 * The host acts with the app's credentials (server token, shell, dialogs), so a message is
 * honoured only when it comes from the top-level frame of a webContents this app created as
 * a Craft window (a main window or the Crafty window) that is showing one of the app's own
 * pages (the packaged `file://` shell or the dev server). Frames inside such a page are refused:
 * Pages render untrusted HTML in iframes that run script (`allow-scripts`), and nothing
 * there may reach main. A top frame on any other URL is refused too, in case a window is ever
 * navigated away from the app.
 */

import type { IpcEventLike, WebContentsLike } from './types'

export type SenderCheck =
  | { ok: true; webContents: WebContentsLike }
  | { ok: false; reason: string }

export function validateRendererSender(
  event: IpcEventLike,
  isOwnedWebContents: (webContentsId: number) => boolean,
  isAppUrl: (url: string) => boolean,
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
    if (typeof frame.url !== 'string' || !isAppUrl(frame.url)) {
      return { ok: false, reason: 'sender is not showing an app page' }
    }
  } catch {
    return { ok: false, reason: 'sender frame is gone' }
  }

  return { ok: true, webContents: sender }
}
