import * as React from 'react'
import { Users, User } from 'lucide-react'
import { cn } from '@/lib/utils'

/** Emoji icon of a team or profile, with a neutral glyph when there is none. */
export function TeamAvatar({
  icon,
  kind = 'team',
  size = 'md',
  className,
}: {
  icon?: string
  kind?: 'team' | 'profile'
  size?: 'sm' | 'md' | 'lg'
  className?: string
}) {
  const box = size === 'lg' ? 'size-11 text-[22px]' : size === 'sm' ? 'size-7 text-[15px]' : 'size-9 text-[18px]'
  const Glyph = kind === 'team' ? Users : User
  return (
    <div
      aria-hidden
      className={cn('flex shrink-0 items-center justify-center rounded-lg bg-fill-hover leading-none', box, className)}
    >
      {icon?.trim() ? <span>{icon.trim()}</span> : <Glyph className="size-4 text-secondary" />}
    </div>
  )
}

/** Small pill shown next to names (Lead, issue counts...). */
export function TeamPill({
  children,
  tone = 'neutral',
  className,
}: {
  children: React.ReactNode
  tone?: 'neutral' | 'accent' | 'warning'
  className?: string
}) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-px text-label-sm font-medium',
        tone === 'accent' && 'bg-info-tint text-info',
        tone === 'warning' && 'bg-destructive-tint text-destructive',
        tone === 'neutral' && 'bg-fill-hover text-secondary',
        className,
      )}
    >
      {children}
    </span>
  )
}

/** Width for the add-team / add-member popup chat: 400px, narrower on phones. */
export function teamPopoverWidth(): number {
  if (typeof window === 'undefined') return 400
  return Math.max(280, Math.min(400, window.innerWidth - 24))
}
