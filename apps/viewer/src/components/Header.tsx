/**
 * Header - App header with branding and controls
 */

import { Sun, Moon, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/**
 * CraftAgentLogo - The Muskeg Hub symbol (brand source: apps/electron/resources/brand/muskeg-hub-symbol.svg)
 */
function CraftAgentLogo({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="116 40 792 792"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        d="M356,92 L428.8,304.7 L413.7,282.3 L493.7,517.3 L457.9,495 L556,730 L156,730 L254.1,495 L218.3,517.3 L298.3,282.3 L283.2,304.7 Z M672,150 L740.4,343.3 L726.2,323 L801.5,536.7 L767.8,516.4 L860,730 L484,730 L576.2,516.4 L542.5,536.7 L617.8,323 L603.6,343.3 Z M152.0,716 H872.0 A32.0,32.0 0 0 1 872.0,780 H152.0 A32.0,32.0 0 0 1 152.0,716 Z"
        fill="currentColor"
      />
    </svg>
  )
}

interface HeaderProps {
  hasSession: boolean
  sessionTitle?: string
  isDark: boolean
  onToggleTheme: () => void
  onClear: () => void
}

export function Header({ hasSession, sessionTitle, isDark, onToggleTheme, onClear }: HeaderProps) {
  const { t } = useTranslation()
  return (
    <header className="shrink-0 grid grid-cols-[auto_1fr_auto] items-center px-4 py-3">
      {/* Logo - links to the project site */}
      <a
        href="https://github.com/tunwinlat/muskeg-hub"
        className="hover:opacity-80 transition-opacity"
        title="Muskeg Hub"
      >
        <CraftAgentLogo className="w-6 h-6 text-[#9570BE]" />
      </a>

      {/* Session title - centered */}
      <div className="flex justify-center">
        {sessionTitle && (
          <span className="text-sm font-semibold text-foreground truncate max-w-md">
            {sessionTitle}
          </span>
        )}
      </div>

      <div className="flex items-center gap-2">
        {/* Clear button (when session is loaded) */}
        {hasSession && (
          <button
            onClick={onClear}
            className="p-1.5 rounded-md bg-background shadow-minimal text-foreground/40 hover:text-foreground/70 transition-colors"
            title={t('viewer.clearSession')}
          >
            <X className="w-4 h-4" />
          </button>
        )}

        {/* Theme toggle */}
        <button
          onClick={onToggleTheme}
          className="p-1.5 rounded-md bg-background shadow-minimal text-foreground/40 hover:text-foreground/70 transition-colors"
          title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
        >
          {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
        </button>
      </div>
    </header>
  )
}
