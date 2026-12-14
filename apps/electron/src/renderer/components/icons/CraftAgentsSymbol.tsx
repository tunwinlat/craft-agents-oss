interface CraftAgentsSymbolProps {
  className?: string
}

/**
 * Muskeg Hub symbol: two spruce on a ground bar (brand source:
 * apps/electron/resources/brand/muskeg-hub-symbol.svg). The component keeps its upstream name.
 * Uses accent color from theme (currentColor from className)
 */
export function CraftAgentsSymbol({ className }: CraftAgentsSymbolProps) {
  return (
    <svg
      viewBox="116 40 792 792"
      className={className}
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
