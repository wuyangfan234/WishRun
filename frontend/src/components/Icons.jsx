// WishRun Orbital Icon System: unified inline SVG React components echoing the Orbital Saturn
// BrandMark (consistent 20x20 optical grid, rounded caps/joins, 1.65 stroke, celestial beacon dots).
// Zero external icon libraries, zero fonts, zero hardcoded color literals (currentColor only).
import React from 'react'

function IconBase({ name, size = 16, strokeWidth = 1.65, className = '', label = '', children, ...rest }) {
  const cls = className ? `ic-brand-icon ${className}` : 'ic-brand-icon'
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cls}
      focusable="false"
      role={label ? 'img' : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : 'true'}
      data-brand-icon={name}
      {...rest}
    >
      {children}
    </svg>
  )
}

/** Kanban / Workbench: three balanced orbital lanes with an active beacon dot. */
export function OrbitBoardIcon(props) {
  return (
    <IconBase name="board" {...props}>
      <rect x="2.5" y="3" width="15" height="14" rx="3.4" />
      <path d="M7.5 3.4V16.6M12.5 3.4V12.2" />
      <circle cx="15" cy="14.2" r="1.25" fill="currentColor" stroke="none" />
    </IconBase>
  )
}

/** Agent Team: sculpted celestial twin-orbit core emblem. */
export function OrbitAgentsIcon(props) {
  return (
    <IconBase name="agents" {...props}>
      <circle cx="10" cy="10" r="3.2" />
      <path d="M3.2 12.6C2.4 10.6 5.2 7.7 9.1 6.3C13 4.9 16.5 5.4 17.2 7.3C17.9 9.2 15.1 12.1 11.2 13.5C7.3 14.9 3.9 14.4 3.2 12.6Z" />
      <circle cx="15.8" cy="5.2" r="1.25" fill="currentColor" stroke="none" />
    </IconBase>
  )
}

/** Schedules: orbital dial with rhythmic arc and crisp hands. */
export function OrbitScheduleIcon(props) {
  return (
    <IconBase name="schedule" {...props}>
      <circle cx="10" cy="10.4" r="6.6" />
      <path d="M10 6.8V10.4L12.6 12" />
      <path d="M6.4 2.8H13.6" />
      <circle cx="15.7" cy="4.8" r="1.15" fill="currentColor" stroke="none" />
    </IconBase>
  )
}

/** Knowledge / Docs & Memories: editorial folio with celestial bookmark beacon. */
export function OrbitKnowledgeIcon(props) {
  return (
    <IconBase name="knowledge" {...props}>
      <path d="M3.2 4.6C3.2 3.8 3.9 3.2 4.7 3.2H8.4C9.3 3.2 10 3.9 10 4.8V16.4C10 15.6 9.3 15 8.4 15H4.4C3.7 15 3.2 14.5 3.2 13.8V4.6Z" />
      <path d="M16.8 4.6C16.8 3.8 16.1 3.2 15.3 3.2H11.6C10.7 3.2 10 3.9 10 4.8V16.4C10 15.6 10.7 15 11.6 15H15.6C16.3 15 16.8 14.5 16.8 13.8V4.6Z" />
      <circle cx="13.5" cy="7.4" r="1.1" fill="currentColor" stroke="none" />
    </IconBase>
  )
}

/** Quota & Usage: precision orbital arc meter with indicator needle. */
export function OrbitQuotaIcon(props) {
  return (
    <IconBase name="quota" {...props}>
      <path d="M4.2 14.8A7 7 0 1 1 15.8 14.8" />
      <path d="M10 11.8L13.4 7.8" />
      <circle cx="10" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="5.2" cy="8.4" r="0.95" fill="currentColor" stroke="none" />
    </IconBase>
  )
}

/** Settings: architectural astrolabe dial ring with orbital cardinal ticks. */
export function OrbitSettingsIcon(props) {
  return (
    <IconBase name="settings" {...props}>
      <circle cx="10" cy="10" r="2.7" />
      <circle cx="10" cy="10" r="6.4" strokeDasharray="7.2 3.1" />
      <path d="M10 2.2V3.6M10 16.4V17.8M2.2 10H3.6M16.4 10H17.8" />
    </IconBase>
  )
}

/** Light theme lamp: luminous sun orb with warm radial filaments. */
export function LampSunIcon(props) {
  return (
    <IconBase name="lamp-sun" {...props}>
      <circle cx="10" cy="10" r="3.6" />
      <path d="M10 2.6V4.1M10 15.9V17.4M2.6 10H4.1M15.9 10H17.4M4.8 4.8L5.9 5.9M14.1 14.1L15.2 15.2M15.2 4.8L14.1 5.9M5.9 14.1L4.8 15.2" />
    </IconBase>
  )
}

/** Dark theme lamp: WishRun crescent moon with companion star beacon. */
export function LampMoonIcon(props) {
  return (
    <IconBase name="lamp-moon" {...props}>
      <path d="M15.7 12.2A6.2 6.2 0 0 1 7.8 4.3A6.4 6.4 0 1 0 15.7 12.2Z" />
      <circle cx="14.6" cy="5.4" r="1.2" fill="currentColor" stroke="none" />
    </IconBase>
  )
}

/** Command search lens with subtle orbital specular arc. */
export function OrbitSearchIcon(props) {
  return (
    <IconBase name="search" {...props}>
      <circle cx="9.1" cy="9.1" r="5.6" />
      <path d="M6.8 7.1A3.2 3.2 0 0 1 9.6 5.9" strokeOpacity="0.6" />
      <path d="M13.3 13.3L17 17" />
    </IconBase>
  )
}

/** Primary send launch vector: crisp aerodynamic upward launch with thrust tail. */
export function SendLaunchIcon(props) {
  return (
    <IconBase name="send" strokeWidth={2.05} {...props}>
      <path d="M10 15.6V4.6" />
      <path d="M5.6 8.8L10 4.2L14.4 8.8" />
    </IconBase>
  )
}

/** Topic dialogue capsule with orbital beacon dot. */
export function OrbitTopicIcon(props) {
  return (
    <IconBase name="topic" {...props}>
      <path d="M4.2 4.2H15.8C16.7 4.2 17.4 4.9 17.4 5.8V12.6C17.4 13.5 16.7 14.2 15.8 14.2H8.4L4.8 17V14.2H4.2C3.3 14.2 2.6 13.5 2.6 12.6V5.8C2.6 4.9 3.3 4.2 4.2 4.2Z" />
      <circle cx="7.4" cy="9.2" r="1.05" fill="currentColor" stroke="none" />
      <path d="M10.4 9.2H13.6" />
    </IconBase>
  )
}

/** Polar star beacon: WishRun's refined replacement for generic AI sparkles/wand clichés. */
export function OrbitSparkIcon(props) {
  return (
    <IconBase name="spark" {...props}>
      <path d="M10 3L11.6 8.4L17 10L11.6 11.6L10 17L8.4 11.6L3 10L8.4 8.4L10 3Z" />
      <circle cx="15.4" cy="4.6" r="1.1" fill="currentColor" stroke="none" />
    </IconBase>
  )
}

/** Thinking / reasoning pulse: concentric orbital signal rings. */
export function OrbitThinkingIcon(props) {
  return (
    <IconBase name="thinking" {...props}>
      <circle cx="10" cy="10" r="2.1" fill="currentColor" stroke="none" />
      <path d="M6.4 6.4A5.1 5.1 0 0 1 13.6 6.4M13.6 13.6A5.1 5.1 0 0 1 6.4 13.6" />
      <path d="M3.9 10A6.2 6.2 0 0 1 6.2 5.2M16.1 10A6.2 6.2 0 0 1 13.8 14.8" strokeOpacity="0.58" />
    </IconBase>
  )
}

/** Active build forge: dynamic orbital chevron + core dot. */
export function OrbitBuildIcon(props) {
  return (
    <IconBase name="build" {...props}>
      <path d="M6.5 6.4L3 10L6.5 13.6M13.5 6.4L17 10L13.5 13.6" />
      <path d="M11.3 4.6L8.7 15.4" />
    </IconBase>
  )
}

/** Active review lens: precision optical arc + focused core. */
export function OrbitReviewIcon(props) {
  return (
    <IconBase name="review" {...props}>
      <path d="M2.6 10C4.5 6.6 7 5 10 5C13 5 15.5 6.6 17.4 10C15.5 13.4 13 15 10 15C7 15 4.5 13.4 2.6 10Z" />
      <circle cx="10" cy="10" r="2.2" />
    </IconBase>
  )
}

/** Topic pin: clean architectural tack with filled state for pinned rows. */
export function OrbitPinIcon({ filled = false, ...props }) {
  return (
    <IconBase name="pin" {...props}>
      <path
        d="M11.8 3.6L16.4 8.2L14.8 9.8L12.6 9.3L9.4 12.5L9.9 14.7L8.5 16.1L6.2 13.8L3.4 16.6M6.2 13.8L3.9 11.5L5.3 10.1L7.5 10.6L10.7 7.4L10.2 5.2L11.8 3.6Z"
        fill={filled ? 'currentColor' : 'none'}
        fillOpacity={filled ? 0.9 : 0}
      />
    </IconBase>
  )
}

/** Plus action: precision balanced cross. */
export function OrbitPlusIcon(props) {
  return (
    <IconBase name="plus" {...props}>
      <path d="M10 4.2V15.8M4.2 10H15.8" />
    </IconBase>
  )
}

/** More pages and actions: three tiles and one orb. */
export function OrbitMoreIcon(props) {
  return (
    <IconBase name="more" {...props}>
      <rect x="3.2" y="3.2" width="5.4" height="5.4" rx="1.5" />
      <rect x="11.4" y="3.2" width="5.4" height="5.4" rx="1.5" />
      <rect x="3.2" y="11.4" width="5.4" height="5.4" rx="1.5" />
      <circle cx="14.1" cy="14.1" r="2.7" />
    </IconBase>
  )
}

/** Palette swatches: three overlapping orbital colour arcs. */
export function OrbitPaletteIcon(props) {
  return (
    <IconBase name="palette" {...props}>
      <circle cx="10" cy="10" r="6.8" />
      <circle cx="7.4" cy="8.2" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="12.2" cy="7.6" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="7.8" cy="12.4" r="1.15" fill="currentColor" stroke="none" />
      <path d="M11.8 12.6A2 2 0 0 0 14.4 12.6" />
    </IconBase>
  )
}

/** Approval inbox tray with live incoming beacon. */
export function OrbitInboxIcon(props) {
  return (
    <IconBase name="inbox" {...props}>
      <path d="M3.2 11.2L5.1 4.6C5.3 3.9 5.9 3.4 6.7 3.4H13.3C14.1 3.4 14.7 3.9 14.9 4.6L16.8 11.2V14.8C16.8 15.8 16 16.6 15 16.6H5C4 16.6 3.2 15.8 3.2 14.8V11.2Z" />
      <path d="M3.4 11.4H7.1L8.3 13H11.7L12.9 11.4H16.6" />
      <circle cx="10" cy="7.4" r="1.15" fill="currentColor" stroke="none" />
    </IconBase>
  )
}

/** Achievement orbital emblem: ringed medal crest with rising beacon star. */
export function OrbitTrophyIcon(props) {
  return (
    <IconBase name="trophy" {...props}>
      <circle cx="10" cy="10.2" r="5.6" />
      <path d="M4.2 12.4C3.6 10.9 5.9 8.9 9.5 7.9C13.1 6.9 16 7.4 16.6 8.9" strokeOpacity="0.65" />
      <path d="M10 6.8L10.9 9.2L13.3 10.1L10.9 11L10 13.4L9.1 11L6.7 10.1L9.1 9.2L10 6.8Z" fill="currentColor" stroke="none" />
      <circle cx="15.8" cy="4.4" r="1.25" fill="currentColor" stroke="none" />
    </IconBase>
  )
}

export const BRAND_ICON_REGISTRY = Object.freeze({
  board: OrbitBoardIcon,
  agents: OrbitAgentsIcon,
  schedule: OrbitScheduleIcon,
  knowledge: OrbitKnowledgeIcon,
  quota: OrbitQuotaIcon,
  settings: OrbitSettingsIcon,
  'lamp-sun': LampSunIcon,
  'lamp-moon': LampMoonIcon,
  search: OrbitSearchIcon,
  send: SendLaunchIcon,
  topic: OrbitTopicIcon,
  spark: OrbitSparkIcon,
  thinking: OrbitThinkingIcon,
  build: OrbitBuildIcon,
  review: OrbitReviewIcon,
  pin: OrbitPinIcon,
  plus: OrbitPlusIcon,
  more: OrbitMoreIcon,
  palette: OrbitPaletteIcon,
  inbox: OrbitInboxIcon,
  trophy: OrbitTrophyIcon,
})
