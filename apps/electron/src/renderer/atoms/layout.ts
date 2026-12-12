import { atom } from 'jotai'

/**
 * The window is in the compact (phone portrait) layout, where the list and the open item take
 * turns on screen. Kept current by AppShell; navigation reads it so picking a list shows the list
 * instead of auto-opening its first item.
 */
export const compactLayoutAtom = atom(false)
