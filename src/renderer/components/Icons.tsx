// Thin line-art icons for the rail, in the same outline style as the reference pack:
// 24×24 grid, no fill, currentColor stroke, ~1.75 weight, rounded caps/joins. They inherit
// the rail's colour states (muted → amber on the active step) via currentColor.

interface IconProps {
  size?: number
}

/** Shared SVG wrapper so every icon is identical in weight and geometry. */
function Svg({ size = 18, children }: IconProps & { children: React.ReactNode }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

/** The tool's mark: an outreach "send" glyph. Always visible in the brand badge. */
export function IconLogo({ size }: IconProps): JSX.Element {
  return (
    <Svg size={size}>
      <path d="M21 3 10.5 13.5" />
      <path d="M21 3 14.5 21l-4-8-8-4L21 3Z" />
    </Svg>
  )
}

/** Setup — sliders / configuration. */
export function IconSetup({ size }: IconProps): JSX.Element {
  return (
    <Svg size={size}>
      <line x1="4" y1="7" x2="20" y2="7" />
      <line x1="4" y1="12" x2="20" y2="12" />
      <line x1="4" y1="17" x2="20" y2="17" />
      <circle cx="9" cy="7" r="2.1" />
      <circle cx="15" cy="12" r="2.1" />
      <circle cx="8" cy="17" r="2.1" />
    </Svg>
  )
}

/** New campaign — a plus. */
export function IconNew({ size }: IconProps): JSX.Element {
  return (
    <Svg size={size}>
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="8" x2="12" y2="16" />
      <line x1="8" y1="12" x2="16" y2="12" />
    </Svg>
  )
}

/** Campaigns — a list. */
export function IconCampaigns({ size }: IconProps): JSX.Element {
  return (
    <Svg size={size}>
      <line x1="8.5" y1="6" x2="20" y2="6" />
      <line x1="8.5" y1="12" x2="20" y2="12" />
      <line x1="8.5" y1="18" x2="20" y2="18" />
      <circle cx="4.2" cy="6" r="1.1" />
      <circle cx="4.2" cy="12" r="1.1" />
      <circle cx="4.2" cy="18" r="1.1" />
    </Svg>
  )
}

/** The open campaign's dashboard — a bar chart. */
export function IconDashboard({ size }: IconProps): JSX.Element {
  return (
    <Svg size={size}>
      <line x1="4" y1="20" x2="20" y2="20" />
      <rect x="5.5" y="12" width="3.4" height="6" rx="0.8" />
      <rect x="10.3" y="8" width="3.4" height="10" rx="0.8" />
      <rect x="15.1" y="14" width="3.4" height="4" rx="0.8" />
    </Svg>
  )
}

/** Activity — a pulse / waveform. */
export function IconActivity({ size }: IconProps): JSX.Element {
  return (
    <Svg size={size}>
      <path d="M3 12h4l2.5-7 4 14 2.5-7H21" />
    </Svg>
  )
}

/** Tools: a spanner, for the account-maintenance jobs that belong to no campaign. */
export function IconTools({ size }: IconProps): JSX.Element {
  return (
    <Svg size={size}>
      <path d="M14.7 6.3a4 4 0 0 0 5.2 5.2l-8.4 8.4a2.1 2.1 0 0 1-3-3l8.4-8.4a4 4 0 0 0-2.2-2.2Z" />
      <path d="M14.7 6.3 17 4a4 4 0 0 1 3 6.8" />
    </Svg>
  )
}

/** The LinkedIn browser window — a window with a title bar. */
export function IconWindow({ size }: IconProps): JSX.Element {
  return (
    <Svg size={size}>
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      <line x1="3" y1="8.75" x2="21" y2="8.75" />
      <circle cx="6" cy="6.6" r="0.55" />
      <circle cx="8.2" cy="6.6" r="0.55" />
    </Svg>
  )
}

/** Inbox — a tray. */
export function IconInbox({ size }: IconProps): JSX.Element {
  return (
    <Svg size={size}>
      <path d="M3 13h5l1.5 3h5L16 13h5" />
      <path d="M5 5h14l2 8v6H3v-6Z" />
    </Svg>
  )
}

/** Memory — a bookmark. */
export function IconMemory({ size }: IconProps): JSX.Element {
  return (
    <Svg size={size}>
      <path d="M6 3h12v18l-6-4-6 4Z" />
    </Svg>
  )
}

/** Posts — a page with lines of writing. */
export function IconPosts({ size }: IconProps): JSX.Element {
  return (
    <Svg size={size}>
      <rect x="4.5" y="3" width="15" height="18" rx="2" />
      <line x1="8" y1="8" x2="16" y2="8" />
      <line x1="8" y1="12" x2="16" y2="12" />
      <line x1="8" y1="16" x2="13" y2="16" />
    </Svg>
  )
}
