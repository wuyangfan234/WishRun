import { t as translate } from '../lib/i18n/index.js'
import React, { useId, useMemo, useState } from 'react'
import { Check, RefreshCw, RotateCcw, Shuffle } from 'lucide-react'
import {
  CURATED_AVATAR_PRESETS,
  deriveAvatarSpec,
  generateAvatarBatch,
  generateRandomAvatarSeed,
  isSafeRasterAvatarDataUrl,
  resolveAvatarSeed,
} from '../lib/agent-avatar.js'

const INK = 'var(--avatar-ink)'
const PAPER = 'var(--avatar-paper)'
const HAIR = 'var(--avatar-hair)'
const CHEEK = 'var(--avatar-cheek)'
const MOUTH_FILL = 'var(--avatar-mouth-fill)'

function renderBackHair(hair) {
  switch (hair) {
    case 2: // Bob cut with soft inward curve
      return (
        <path
          d="M27 42 C25 56, 26 70, 33 76 L67 76 C74 70, 75 56, 73 42 C72 24, 62 17, 50 17 C38 17, 28 24, 27 42 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.3"
          strokeLinejoin="round"
        />
      )
    case 3: // Long sleek shoulder hair
      return (
        <path
          d="M26 42 C23 60, 22 78, 25 94 L75 94 C78 78, 77 60, 74 42 C72 22, 62 16, 50 16 C38 16, 28 22, 26 42 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.3"
          strokeLinejoin="round"
        />
      )
    case 4: // High top bun
      return (
        <g>
          <circle cx="50" cy="14" r="10.5" fill={HAIR} stroke={INK} strokeWidth="2.3" />
          <path d="M41 21 C44 19, 56 19, 59 21" stroke={PAPER} strokeWidth="1.5" strokeLinecap="round" fill="none" />
        </g>
      )
    case 5: // Fluffy curly cloud
      return (
        <path
          d="M24 54 C19 46, 20 35, 27 29 C28 20, 36 14, 46 15 C51 11, 61 12, 66 18 C75 19, 80 28, 77 37 C81 44, 80 54, 73 60 L27 60 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.3"
          strokeLinejoin="round"
        />
      )
    case 8: // Low twin puffs / wavy shoulder locks
      return (
        <g>
          <circle cx="25" cy="59" r="9.5" fill={HAIR} stroke={INK} strokeWidth="2.2" />
          <circle cx="75" cy="59" r="9.5" fill={HAIR} stroke={INK} strokeWidth="2.2" />
          <path
            d="M28 42 C28 23, 38 17, 50 17 C62 17, 72 23, 72 42 L68 62 L32 62 Z"
            fill={HAIR}
            stroke={INK}
            strokeWidth="2.2"
          />
        </g>
      )
    default:
      return null
  }
}

function renderOutfit(outfit, shirtColor) {
  const baseBody = (
    <path
      d="M17 102 C19 83, 30 76, 43 75 L57 75 C70 76, 81 83, 83 102 Z"
      fill={shirtColor}
      stroke={INK}
      strokeWidth="2.4"
      strokeLinejoin="round"
    />
  )

  switch (outfit) {
    case 1: // Collared shirt + sweater V
      return (
        <g>
          {baseBody}
          <path d="M40 75 L50 88 L60 75" fill={PAPER} stroke={INK} strokeWidth="2.1" strokeLinejoin="round" />
          <path d="M42 74 L46 82 L50 79 L54 82 L58 74" fill="none" stroke={INK} strokeWidth="1.9" strokeLinejoin="round" />
        </g>
      )
    case 2: // Editorial turtleneck
      return (
        <g>
          {baseBody}
          <rect x="41.5" y="70" width="17" height="11" rx="4" fill={shirtColor} stroke={INK} strokeWidth="2.2" />
          <path d="M42.5 75.5 H57.5" stroke={INK} strokeWidth="1.4" strokeLinecap="round" />
        </g>
      )
    case 3: // Casual hoodie with drawstrings
      return (
        <g>
          {baseBody}
          <path d="M36 77 C41 84, 59 84, 64 77" fill="none" stroke={INK} strokeWidth="2.1" strokeLinecap="round" />
          <path d="M45 83 V95 M55 83 V94" stroke={PAPER} strokeWidth="2.1" strokeLinecap="round" />
          <path d="M45 83 V95 M55 83 V94" stroke={INK} strokeWidth="0.9" strokeLinecap="round" />
        </g>
      )
    case 4: // Structured blazer lapel
      return (
        <g>
          {baseBody}
          <path d="M41 75 L50 93 L59 75 Z" fill={PAPER} stroke={INK} strokeWidth="2.1" strokeLinejoin="round" />
          <path d="M35 77 L44 92 L41 75 M65 77 L56 92 L59 75" fill="none" stroke={INK} strokeWidth="2" strokeLinejoin="round" />
        </g>
      )
    case 5: // Boat-neck with soft stripe accent
      return (
        <g>
          {baseBody}
          <path d="M35 78 C43 82, 57 82, 65 78" fill="none" stroke={INK} strokeWidth="2" strokeLinecap="round" />
          <path d="M24 91 C38 94, 62 94, 76 91" fill="none" stroke={PAPER} strokeWidth="2.2" strokeLinecap="round" opacity="0.65" />
        </g>
      )
    default: // Classic crewneck sweater
      return (
        <g>
          {baseBody}
          <path d="M40 76 C44 82, 56 82, 60 76" fill="none" stroke={INK} strokeWidth="2.1" strokeLinecap="round" />
        </g>
      )
  }
}

function renderHeadShape(head) {
  switch (head) {
    case 1: // Friendly round-oval
      return (
        <path
          d="M31 46 C31 30, 39 24, 50 24 C61 24, 69 30, 69 46 C69 61, 61 71, 50 71 C39 71, 31 61, 31 46 Z"
          fill={PAPER}
          stroke={INK}
          strokeWidth="2.4"
        />
      )
    case 2: // Slightly structured jaw
      return (
        <path
          d="M32 45 C32 29, 40 24, 50 24 C60 24, 68 29, 68 45 C68 57, 65 65, 58 69 C54 71, 46 71, 42 69 C35 65, 32 57, 32 45 Z"
          fill={PAPER}
          stroke={INK}
          strokeWidth="2.4"
        />
      )
    case 3: // Soft heart-oval
      return (
        <path
          d="M31.5 44 C31.5 29, 39.5 24, 50 24 C60.5 24, 68.5 29, 68.5 44 C68.5 58, 59.5 70.5, 50 71.5 C40.5 70.5, 31.5 58, 31.5 44 Z"
          fill={PAPER}
          stroke={INK}
          strokeWidth="2.4"
        />
      )
    default: // Classic balanced oval
      return (
        <ellipse cx="50" cy="47.5" rx="18.5" ry="23" fill={PAPER} stroke={INK} strokeWidth="2.4" />
      )
  }
}

function renderFrontHair(hair) {
  switch (hair) {
    case 0: // Classic side-swept executive crop
      return (
        <path
          d="M30 43 C29 29, 37 20, 51 20 C64 20, 71 28, 70 43 C68 35, 62 31, 53 31 C45 31, 37 35, 32 41 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.2"
          strokeLinejoin="round"
        />
      )
    case 1: // Creative wavy tuft
      return (
        <path
          d="M30 44 C28 31, 34 21, 45 20 C48 16, 57 16, 61 21 C69 22, 72 31, 70 44 C67 36, 62 33, 56 35 C52 30, 44 31, 39 36 C35 35, 32 39, 30 44 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.2"
          strokeLinejoin="round"
        />
      )
    case 2: // Bob curtain bangs
      return (
        <path
          d="M30 42 C31 28, 39 21, 50 21 C61 21, 69 28, 70 42 C65 36, 58 31, 51 28 C46 33, 38 37, 30 42 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.1"
          strokeLinejoin="round"
        />
      )
    case 3: // Sleek middle part
      return (
        <path
          d="M30 44 C31 28, 39 20, 50 20 C61 20, 69 28, 70 44 C65 35, 58 29, 50 26 C42 29, 35 35, 30 44 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.1"
          strokeLinejoin="round"
        />
      )
    case 4: // Clean pulled-back hairline for top bun
      return (
        <path
          d="M31 41 C32 27, 40 21, 50 21 C60 21, 68 27, 69 41 C65 33, 58 29, 50 29 C42 29, 35 33, 31 41 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.1"
          strokeLinejoin="round"
        />
      )
    case 5: // Curly cloud bangs
      return (
        <path
          d="M30 39 C33 32, 39 31, 44 34 C48 29, 55 29, 59 34 C64 31, 68 33, 70 39 C68 27, 60 21, 50 21 C40 21, 32 27, 30 39 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.1"
          strokeLinejoin="round"
        />
      )
    case 6: // Slicked-back parted wave
      return (
        <path
          d="M30 43 C29 27, 38 18, 52 19 C64 19, 71 27, 70 43 C67 34, 62 28, 52 27 C42 26, 35 32, 30 43 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.2"
          strokeLinejoin="round"
        />
      )
    case 7: // Short energetic spiky tuft
      return (
        <path
          d="M31 42 C30 32, 34 25, 40 22 L43 17 L49 21 L55 16 L59 22 C66 24, 70 31, 69 42 C64 34, 57 31, 50 31 C42 31, 36 35, 31 42 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.1"
          strokeLinejoin="round"
        />
      )
    case 8: // Soft blunt fringe for twin puffs
      return (
        <path
          d="M31 39 C32 26, 40 20, 50 20 C60 20, 68 26, 69 39 C62 35, 56 34, 50 34 C44 34, 38 35, 31 39 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.1"
          strokeLinejoin="round"
        />
      )
    case 9: // Fluffy side-parted bangs
      return (
        <path
          d="M29 44 C29 28, 37 19, 50 19 C63 19, 71 27, 71 43 C66 36, 61 33, 55 34 C51 35, 46 39, 39 39 C35 39, 31 41, 29 44 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2.2"
          strokeLinejoin="round"
        />
      )
    case 10: // Minimalist clean buzz cut
      return (
        <path
          d="M31.5 40 C32 27, 40 22, 50 22 C60 22, 68 27, 68.5 40 C65 34, 58 31.5, 50 31.5 C42 31.5, 35 34, 31.5 40 Z"
          fill={HAIR}
          stroke={INK}
          strokeWidth="2"
          strokeLinejoin="round"
        />
      )
    case 11: // Editorial knit beanie
      return (
        <g>
          <path
            d="M29 38 C29 22, 38 15, 50 15 C62 15, 71 22, 71 38 Z"
            fill={HAIR}
            stroke={INK}
            strokeWidth="2.3"
            strokeLinejoin="round"
          />
          <rect x="27.5" y="32.5" width="45" height="7" rx="3.5" fill={PAPER} stroke={INK} strokeWidth="2.1" />
          <path d="M36 33 V39 M45 33 V39 M55 33 V39 M64 33 V39" stroke={INK} strokeWidth="1.3" strokeLinecap="round" />
        </g>
      )
    default:
      return null
  }
}

function renderBrows(brows) {
  switch (brows) {
    case 1: // Thick expressive straight
      return (
        <g stroke={INK} strokeWidth="2.6" strokeLinecap="round" fill="none">
          <path d="M37 42.5 H45" />
          <path d="M55 42.5 H63" />
        </g>
      )
    case 2: // Curious one raised
      return (
        <g stroke={INK} strokeWidth="2.1" strokeLinecap="round" fill="none">
          <path d="M37 43 C39.5 41.5, 42.5 41.5, 45 42.5" />
          <path d="M55 41 C57.5 39, 60.5 39, 63 41" />
        </g>
      )
    case 3: // Gentle high arc
      return (
        <g stroke={INK} strokeWidth="2" strokeLinecap="round" fill="none">
          <path d="M37.5 42 C40 39.5, 43 39.5, 45 41.5" />
          <path d="M55 41.5 C57 39.5, 60 39.5, 62.5 42" />
        </g>
      )
    case 4: // Focused slight angle
      return (
        <g stroke={INK} strokeWidth="2.2" strokeLinecap="round" fill="none">
          <path d="M37.5 41.5 L45 43" />
          <path d="M62.5 41.5 L55 43" />
        </g>
      )
    case 5: // Subtle minimalist
      return (
        <g stroke={INK} strokeWidth="1.8" strokeLinecap="round" fill="none">
          <path d="M38 42.5 Q41.5 41 44.5 42" />
          <path d="M55.5 42 Q58.5 41 62 42.5" />
        </g>
      )
    default: // Natural soft arc
      return (
        <g stroke={INK} strokeWidth="2.1" strokeLinecap="round" fill="none">
          <path d="M37.5 42.5 Q41 40.5 45 42" />
          <path d="M55 42 Q59 40.5 62.5 42.5" />
        </g>
      )
  }
}

function renderEyes(eyes) {
  switch (eyes) {
    case 1: // Friendly bright ovals with tiny gleam
      return (
        <g>
          <ellipse cx="41.5" cy="48.5" rx="2.4" ry="2.9" fill={INK} />
          <ellipse cx="58.5" cy="48.5" rx="2.4" ry="2.9" fill={INK} />
          <circle cx="42.3" cy="47.4" r="0.8" fill={PAPER} />
          <circle cx="59.3" cy="47.4" r="0.8" fill={PAPER} />
        </g>
      )
    case 2: // Warm happy arches
      return (
        <g stroke={INK} strokeWidth="2.3" strokeLinecap="round" fill="none">
          <path d="M38.5 49.5 Q41.5 45.5 44.5 49.5" />
          <path d="M55.5 49.5 Q58.5 45.5 61.5 49.5" />
        </g>
      )
    case 3: // Calm half-lid observant
      return (
        <g>
          <path d="M38 47.5 H45" stroke={INK} strokeWidth="2.1" strokeLinecap="round" />
          <path d="M55 47.5 H62" stroke={INK} strokeWidth="2.1" strokeLinecap="round" />
          <circle cx="41.5" cy="49.5" r="2" fill={INK} />
          <circle cx="58.5" cy="49.5" r="2" fill={INK} />
        </g>
      )
    case 4: // Playful wink
      return (
        <g>
          <circle cx="41.5" cy="48.5" r="2.4" fill={INK} />
          <path d="M55.5 49 Q58.5 46 61.5 49" stroke={INK} strokeWidth="2.3" strokeLinecap="round" fill="none" />
        </g>
      )
    case 5: // Gentle relaxed almond
      return (
        <g>
          <path d="M38.2 48.8 Q41.5 46.5 44.8 48.8" stroke={INK} strokeWidth="2.1" strokeLinecap="round" fill="none" />
          <path d="M55.2 48.8 Q58.5 46.5 61.8 48.8" stroke={INK} strokeWidth="2.1" strokeLinecap="round" fill="none" />
          <circle cx="41.5" cy="49.2" r="1.5" fill={INK} />
          <circle cx="58.5" cy="49.2" r="1.5" fill={INK} />
        </g>
      )
    case 6: // Crisp side-glance dots
      return (
        <g>
          <circle cx="42.5" cy="48.5" r="2.3" fill={INK} />
          <circle cx="59.5" cy="48.5" r="2.3" fill={INK} />
        </g>
      )
    case 7: // Expressive bright wide dots
      return (
        <g>
          <circle cx="41.5" cy="48.5" r="2.7" fill={INK} />
          <circle cx="58.5" cy="48.5" r="2.7" fill={INK} />
          <circle cx="40.6" cy="47.5" r="0.85" fill={PAPER} />
          <circle cx="57.6" cy="47.5" r="0.85" fill={PAPER} />
        </g>
      )
    default: // Classic Notion ink dots
      return (
        <g>
          <circle cx="41.5" cy="48.5" r="2.3" fill={INK} />
          <circle cx="58.5" cy="48.5" r="2.3" fill={INK} />
        </g>
      )
  }
}

function renderNose(nose) {
  switch (nose) {
    case 1: // Cute soft U-button
      return <path d="M48.5 54.5 Q50 56.5 51.8 54.5" stroke={INK} strokeWidth="1.9" strokeLinecap="round" fill="none" />
    case 2: // Minimalist editorial scoop
      return <path d="M50 51.5 Q51.8 54.5 49.5 56" stroke={INK} strokeWidth="1.9" strokeLinecap="round" fill="none" />
    case 3: // Crisp straight angle
      return <path d="M50 50.5 L48.5 55.5 H51.5" stroke={INK} strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    case 4: // Soft angled bridge
      return <path d="M49.5 51 C51.2 53, 51.2 55.5, 49.2 56.2" stroke={INK} strokeWidth="1.9" strokeLinecap="round" fill="none" />
    default: // Classic Notion soft L-curve
      return <path d="M50 50.5 C49.5 53, 48.5 55, 51.2 55.8" stroke={INK} strokeWidth="1.9" strokeLinecap="round" fill="none" />
  }
}

function renderMouth(mouth) {
  switch (mouth) {
    case 1: // Cheerful open grin
      return (
        <g>
          <path d="M43.5 60.5 Q50 67.5 56.5 60.5 Z" fill={MOUTH_FILL} stroke={INK} strokeWidth="2" strokeLinejoin="round" />
          <path d="M45 61.5 H55" stroke={PAPER} strokeWidth="1.6" strokeLinecap="round" />
        </g>
      )
    case 2: // Confident asymmetric smirk
      return <path d="M45 62.5 Q51 64 56 60.5" stroke={INK} strokeWidth="2.1" strokeLinecap="round" fill="none" />
    case 3: // Calm serene subtle smile
      return <path d="M45.5 62.2 Q50 63.8 54.5 62.2" stroke={INK} strokeWidth="2" strokeLinecap="round" fill="none" />
    case 4: // Playful little 'o'
      return <ellipse cx="50" cy="62.5" rx="2.3" ry="2.6" fill={MOUTH_FILL} stroke={INK} strokeWidth="1.9" />
    case 5: // Warm wide smile
      return <path d="M43 60.8 Q50 66.2 57 60.8" stroke={INK} strokeWidth="2.1" strokeLinecap="round" fill="none" />
    case 6: // Thoughtful poised line
      return <path d="M45.5 62.5 Q50 61.6 54.5 62.5" stroke={INK} strokeWidth="2" strokeLinecap="round" fill="none" />
    case 7: // Subtle playful curve
      return <path d="M45 61.8 Q47.5 64 50 61.8 Q52.5 64 55 61.8" stroke={INK} strokeWidth="1.9" strokeLinecap="round" fill="none" />
    default: // Classic warm smile
      return <path d="M44.5 61.2 Q50 65.5 55.5 61.2" stroke={INK} strokeWidth="2.1" strokeLinecap="round" fill="none" />
  }
}

function renderGlasses(glasses) {
  switch (glasses) {
    case 1: // Classic round wire-frame
      return (
        <g stroke={INK} strokeWidth="1.9" fill="none">
          <circle cx="41.5" cy="48.5" r="6" />
          <circle cx="58.5" cy="48.5" r="6" />
          <path d="M47.5 48.5 H52.5" />
          <path d="M31.5 47.5 L35.5 48.2 M64.5 48.2 L68.5 47.5" strokeLinecap="round" />
        </g>
      )
    case 2: // Modern rectangular frames
      return (
        <g stroke={INK} strokeWidth="2" fill="none">
          <rect x="35" y="44" width="12.5" height="9" rx="2.6" />
          <rect x="52.5" y="44" width="12.5" height="9" rx="2.6" />
          <path d="M47.5 48 H52.5" />
          <path d="M31.5 47 L35 47.5 M65 47.5 L68.5 47" strokeLinecap="round" />
        </g>
      )
    case 3: // Scholar browline half-rim
      return (
        <g stroke={INK} fill="none">
          <path d="M35 45.2 H47.5" strokeWidth="2.7" strokeLinecap="round" />
          <path d="M52.5 45.2 H65" strokeWidth="2.7" strokeLinecap="round" />
          <path d="M36 45.5 V51.2 C36 52.8, 37.5 53.6, 41.2 53.6 C45 53.6, 46.5 52.8, 46.5 51.2 V45.5" strokeWidth="1.5" />
          <path d="M53.5 45.5 V51.2 C53.5 52.8, 55 53.6, 58.8 53.6 C62.5 53.6, 64 52.8, 64 51.2 V45.5" strokeWidth="1.5" />
          <path d="M47.5 46.8 H52.5" strokeWidth="1.9" />
        </g>
      )
    case 4: // Bold editorial round
      return (
        <g stroke={INK} strokeWidth="2.5" fill="none">
          <circle cx="41.2" cy="48.5" r="6.2" />
          <circle cx="58.8" cy="48.5" r="6.2" />
          <path d="M47.4 48.2 H52.6" strokeWidth="2.2" />
        </g>
      )
    case 5: // Subtle angled frames
      return (
        <g stroke={INK} strokeWidth="1.9" fill="none" strokeLinejoin="round">
          <path d="M34.5 45 L47.5 46 L46.5 53 L36 53 Z" />
          <path d="M65.5 45 L52.5 46 L53.5 53 L64 53 Z" />
          <path d="M47.5 47.5 H52.5" />
        </g>
      )
    default:
      return null
  }
}

function renderDetail(detail) {
  switch (detail) {
    case 1: // Soft rosy cheeks
      return (
        <g fill={CHEEK}>
          <ellipse cx="36.5" cy="55.5" rx="3.5" ry="2" />
          <ellipse cx="63.5" cy="55.5" rx="3.5" ry="2" />
        </g>
      )
    case 2: // Light editorial freckles
      return (
        <g fill={INK} opacity="0.45">
          <circle cx="36" cy="54.5" r="0.8" />
          <circle cx="38.5" cy="55.8" r="0.8" />
          <circle cx="36.8" cy="57" r="0.8" />
          <circle cx="64" cy="54.5" r="0.8" />
          <circle cx="61.5" cy="55.8" r="0.8" />
          <circle cx="63.2" cy="57" r="0.8" />
        </g>
      )
    case 3: // Neat minimalist chin goatee
      return (
        <path
          d="M46.5 67.2 Q50 69.5 53.5 67.2"
          stroke={INK}
          strokeWidth="2.1"
          strokeLinecap="round"
          fill="none"
        />
      )
    case 4: // Small minimalist stud earrings
      return (
        <g>
          <circle cx="30.2" cy="53.5" r="1.7" fill={PAPER} stroke={INK} strokeWidth="1.4" />
          <circle cx="69.8" cy="53.5" r="1.7" fill={PAPER} stroke={INK} strokeWidth="1.4" />
        </g>
      )
    case 5: // Subtle leaf lapel pin
      return (
        <path
          d="M61 86 C61 82.5, 64.5 80.5, 67.5 81.2 C67 84.5, 64.5 86.5, 61 86 Z"
          fill="var(--avatar-shirt-0)"
          stroke={INK}
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      )
    default:
      return null
  }
}

/**
 * Deterministic Notion-style illustrated circular Agent avatar.
 * Renders pure inline SVG with theme-aware CSS variables (light & dark contrast safe),
 * or a safe raster data-URL when present with automatic SVG fallback.
 */
export function AgentAvatar({
  agent = null,
  avatar = '',
  id = '',
  role = '',
  name = '',
  size = 24,
  className = '',
  title = '',
  testId = 'agent-avatar',
}) {
  const clipId = useId()
  const [imgFailed, setImgFailed] = useState(false)
  const rawAvatar = String(avatar || agent?.avatar || '').trim()
  const isRaster = !imgFailed && isSafeRasterAvatarDataUrl(rawAvatar)

  const seed = useMemo(
    () => resolveAvatarSeed({ avatar, agent, id, role, name }),
    [avatar, agent, id, role, name],
  )
  const spec = useMemo(() => deriveAvatarSpec(seed), [seed])
  const label = title || agent?.name || name || 'Agent'

  const side = `calc(${size}px * var(--ui-scale))` // the display scale: 1 on phones and at 100%

  if (isRaster) {
    return (
      <span
        className={`ic-agent-avatar is-raster ${className}`}
        style={{ width: side, height: side }}
        title={label}
        data-testid={testId}
        data-avatar-seed={seed}
      >
        <img
          src={rawAvatar}
          alt={label}
          className="ic-agent-avatar-img"
          draggable={false}
          onError={() => setImgFailed(true)}
        />
      </span>
    )
  }

  const bgVar = `var(--avatar-bg-${spec.bgIndex})`
  const shirtVar = `var(--avatar-shirt-${spec.shirtIndex})`

  return (
    <span
      className={`ic-agent-avatar ${className}`}
      style={{ width: side, height: side }}
      title={label}
      data-testid={testId}
      data-avatar-seed={seed}
      aria-hidden="true"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 100 100"
        fill="none"
        className="ic-agent-avatar-svg"
        focusable="false"
      >
        <defs>
          <clipPath id={clipId}>
            <circle cx="50" cy="50" r="47.5" />
          </clipPath>
        </defs>

        <circle cx="50" cy="50" r="47.5" fill={bgVar} />

        <g clipPath={`url(#${clipId})`}>
          {renderBackHair(spec.hair)}
          {renderOutfit(spec.outfit, shirtVar)}

          {/* Neck */}
          <path
            d="M43.5 66 V76.5 C43.5 79, 56.5 79, 56.5 76.5 V66 Z"
            fill={PAPER}
            stroke={INK}
            strokeWidth="2.2"
            strokeLinejoin="round"
          />

          {/* Ears */}
          <circle cx="31.2" cy="50.5" r="4.2" fill={PAPER} stroke={INK} strokeWidth="2.2" />
          <circle cx="68.8" cy="50.5" r="4.2" fill={PAPER} stroke={INK} strokeWidth="2.2" />

          {/* Head */}
          {renderHeadShape(spec.head)}

          {/* Subtle facial/collar accents behind glasses */}
          {spec.detail === 1 || spec.detail === 2 || spec.detail === 3 ? renderDetail(spec.detail) : null}

          {/* Facial Features */}
          {renderBrows(spec.brows)}
          {renderEyes(spec.eyes)}
          {renderNose(spec.nose)}
          {renderMouth(spec.mouth)}

          {/* Hair bangs / top cap */}
          {renderFrontHair(spec.hair)}

          {/* Eyewear */}
          {renderGlasses(spec.glasses)}

          {/* Earrings or lapel pin rendered cleanly on top */}
          {spec.detail === 4 || spec.detail === 5 ? renderDetail(spec.detail) : null}
        </g>

        {/* Crisp theme-aware outer contour so avatar never blurs into light or dark surfaces */}
        <circle cx="50" cy="50" r="47.5" stroke="var(--avatar-ring)" strokeWidth="2.6" fill="none" />
      </svg>
    </span>
  )
}

/**
 * Visual Notion-style avatar selector with curated gallery, batch shuffle, and 1-click randomizer.
 */
export function AvatarPicker({
  value = '',
  agentId = '',
  role = 'builder',
  name = '',
  onChange,
}) {
  const [gallery, setGallery] = useState(() => [...CURATED_AVATAR_PRESETS])
  const currentSeed = resolveAvatarSeed({ avatar: value, id: agentId, role, name })
  const currentInGallery = gallery.some(s => s === value || resolveAvatarSeed({ avatar: s }) === currentSeed)

  const handleRandom = () => {
    const next = generateRandomAvatarSeed(role || 'agent')
    onChange?.(next)
  }

  const handleShuffleBatch = () => {
    setGallery(prev => generateAvatarBatch(12, [...prev, value], role || 'p'))
  }

  return (
    <div className="ic-avatar-picker" data-testid="avatar-picker">
      <div className="ic-avatar-picker-head">
        <div className="ic-avatar-picker-preview">
          <AgentAvatar
            avatar={value}
            id={agentId}
            role={role}
            name={name}
            size={56}
            testId="avatar-picker-preview"
          />
        </div>
        <div className="ic-avatar-picker-actions">
          <div className="ic-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="ic-btn sm"
              onClick={handleRandom}
              data-testid="btn-avatar-random"
              title={translate('avatar.generateANewNotionStyleAvatar')}
            >
              <Shuffle size={13} />
              {translate('avatar.randomize')}
            </button>
            <button
              type="button"
              className="ic-btn sm"
              onClick={handleShuffleBatch}
              data-testid="btn-avatar-shuffle-batch"
              title={translate('avatar.refreshAvatarSuggestions')}
            >
              <RefreshCw size={12} />
              {translate('avatar.moreOptions')}
            </button>
            {Boolean(value) && (
              <button
                type="button"
                className="ic-btn sm"
                onClick={() => onChange?.('')}
                data-testid="btn-avatar-reset"
                title={translate('avatar.removeCustomAvatarAndGenerateA')}
              >
                <RotateCcw size={12} />
                {translate('avatar.useId')}
              </button>
            )}
          </div>
          <div className="ic-hint">
            {translate('avatar.chooseAnAvatarOrGenerateOne')}
          </div>
        </div>
      </div>

      <div className="ic-avatar-picker-grid" data-testid="avatar-picker-grid" role="listbox" aria-label={translate('avatar.avatarOptions')}>
        {!currentInGallery && (
          <button
            type="button"
            role="option"
            aria-selected="true"
            className="ic-avatar-option is-active is-current"
            title={value ? translate('avatar.currentAvatar') : translate('avatar.currentAvatarGeneratedFromId')}
            data-testid="avatar-option-current"
          >
            <AgentAvatar avatar={value} id={agentId} role={role} name={name} size={40} testId="avatar-option-svg-current" />
            <span className="ic-avatar-option-check" aria-hidden="true">
              <Check size={9} strokeWidth={3} />
            </span>
          </button>
        )}
        {gallery.map((presetSeed, idx) => {
          const presetResolved = resolveAvatarSeed({ avatar: presetSeed })
          const active = value === presetSeed || currentSeed === presetResolved
          return (
            <button
              key={presetSeed}
              type="button"
              role="option"
              aria-selected={active}
              className={`ic-avatar-option ${active ? 'is-active' : ''}`}
              onClick={() => onChange?.(presetSeed)}
              title={translate('avatar.selectThisAvatar')}
              data-testid={`avatar-option-${idx}`}
            >
              <AgentAvatar avatar={presetSeed} size={40} testId={`avatar-option-svg-${idx}`} />
              {active && (
                <span className="ic-avatar-option-check" aria-hidden="true">
                  <Check size={9} strokeWidth={3} />
                </span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export default AgentAvatar
