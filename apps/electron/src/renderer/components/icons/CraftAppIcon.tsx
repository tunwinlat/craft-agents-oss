import craftLogo from "@/assets/craft_logo_c.svg"

interface CraftAppIconProps {
  className?: string
  size?: number
}

/**
 * CraftAppIcon - Displays the full-colour Muskeg Hub app mark (asset keeps its upstream file name)
 */
export function CraftAppIcon({ className, size = 64 }: CraftAppIconProps) {
  return (
    <img
      src={craftLogo}
      alt="Muskeg Hub"
      width={size}
      height={size}
      className={className}
    />
  )
}
