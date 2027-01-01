import {
  INSET, RADIUS, THREADS, makeParticles, burstDistance, threadPhase, threadY, rollAngle, restAt, sampleMotion, retarget,
} from './effort-slider.js'

const TAU = Math.PI * 2

function scaleCanvas(canvas, width, height) {
  const dpr = window.devicePixelRatio || 1
  canvas.width = Math.round(width * dpr)
  canvas.height = Math.round(height * dpr)
  const ctx = canvas.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  return ctx
}

function drawWeave(ctx, length, frame, reduced, ink, paper) {
  const { position } = frame
  const distance = position * length
  ctx.save()
  ctx.fillStyle = ink
  for (let strand = 0; strand < THREADS; strand++) {
    for (let x = strand % 3; x < distance; x += 2.6) {
      const fraction = x / distance
      const phase = threadPhase(x, strand)
      ctx.globalAlpha = (0.08 + 0.32 * fraction) * (0.65 + 0.35 * Math.cos(phase))
      ctx.fillRect(x, threadY(phase, fraction), 1, 1)
    }
  }
  ctx.translate(distance, 0)
  // The centre stays legible at every position. A small satellite follows
  // the drag while the four-point cutout opens with the selected depth.
  ctx.globalAlpha = 1
  ctx.beginPath()
  ctx.arc(0, 0, RADIUS, 0, TAU)
  ctx.fillStyle = paper
  ctx.fill()
  ctx.lineWidth = 1
  ctx.strokeStyle = ink
  ctx.globalAlpha = 0.35
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(0, 0, RADIUS - 2.2, 0, TAU)
  ctx.fillStyle = ink
  ctx.globalAlpha = 1
  ctx.fill()
  const span = 4.7 + 2 * position
  const waist = span * .23
  ctx.rotate(reduced ? 0 : (position - 1) * Math.PI / 2)
  ctx.fillStyle = paper
  ctx.beginPath()
  ctx.moveTo(0, -span)
  for (let i = 0; i < 4; i++) {
    ctx.quadraticCurveTo(waist, -waist, span, 0)
    ctx.rotate(TAU / 4)
  }
  ctx.fill()
  ctx.rotate(rollAngle(distance, reduced) * .12 - Math.PI / 4)
  ctx.beginPath()
  ctx.arc(7.6, 0, 1.25, 0, TAU)
  ctx.fill()
  ctx.restore()
}

// Dust alone escapes the field's scroll mask. Read the origin once and follow scrolling by event.
function startDust(origin, length) {
  const canvas = document.createElement('canvas')
  canvas.className = 'ic-effort-dust'
  canvas.setAttribute('aria-hidden', 'true')
  const width = window.innerWidth, height = window.innerHeight
  const ctx = scaleCanvas(canvas, width, height)
  const particles = makeParticles(length).filter((_, index) => index % 4 === 0)
  let left, center
  function locate() {
    const rect = origin.getBoundingClientRect()
    left = rect.left + INSET
    center = rect.top + rect.height / 2
  }
  locate()
  document.body.appendChild(canvas)
  window.addEventListener('scroll', locate, true)
  return {
    draw({ age, dust }, ink) {
      ctx.clearRect(0, 0, width, height)
      ctx.fillStyle = ink
      const alpha = dust * (0.3 + 0.65 * Math.max(0, 1 - age / 300))
      for (const p of particles) {
        const distance = burstDistance(age, p.reach * .27, p.delay)
        ctx.globalAlpha = alpha * p.alpha * Math.min(1, distance / 12 + Math.max(0, 1 - age / 60))
        ctx.beginPath()
        ctx.arc(left + p.x + p.dx * distance, center + p.y + p.dy * distance, p.size / 2, 0, TAU)
        ctx.fill()
      }
    },
    remove() {
      window.removeEventListener('scroll', locate, true)
      canvas.remove()
    },
  }
}

export function mountEffortDrawing(track, initial) {
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const canvas = track.querySelector('canvas')
  let state = restAt(initial)
  let raf = 0, dust, ctx, width, height, ink, paper, speck, drawn

  function paint(now) {
    raf = 0
    const frame = sampleMotion(state, now)
    const length = Math.max(0, width - 2 * INSET)
    if (frame.dust) {
      dust ??= startDust(canvas, length)
      dust.draw(frame, speck)
    } else if (dust) {
      dust.remove()
      dust = null
    }
    canvas.style.opacity = frame.opacity
    if (frame.opacity && frame.position !== drawn) {
      ctx.clearRect(0, 0, width, height)
      ctx.save()
      ctx.translate(INSET, height / 2)
      drawWeave(ctx, length, frame, motion.matches, ink, paper)
      ctx.restore()
      drawn = frame.position
    }
    if (frame.active) raf = requestAnimationFrame(paint)
  }

  function refresh() {
    const box = canvas.getBoundingClientRect()
    width = box.width
    height = box.height
    const style = getComputedStyle(canvas)
    ink = style.color
    speck = style.getPropertyValue('--text-primary').trim()
    paper = style.getPropertyValue('--surface-raised').trim()
    ctx = scaleCanvas(canvas, width, height)
    drawn = null
    if (motion.matches) state = restAt(state.to)
    dust?.remove()
    dust = null
    cancelAnimationFrame(raf)
    paint(performance.now())
  }

  refresh()
  const resize = new ResizeObserver(refresh)
  resize.observe(track)
  const theme = new MutationObserver(refresh)
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-palette'] })
  motion.addEventListener('change', refresh)
  window.addEventListener('resize', refresh)
  return {
    move(position, animate = true) {
      state = retarget(state, position, performance.now(), !animate || motion.matches)
      if (!raf) raf = requestAnimationFrame(paint)
    },
    dispose() {
      cancelAnimationFrame(raf)
      dust?.remove()
      resize.disconnect()
      theme.disconnect()
      motion.removeEventListener('change', refresh)
      window.removeEventListener('resize', refresh)
    },
  }
}
