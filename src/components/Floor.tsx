import { useEffect, useId, useRef } from 'react'

// One animation clock for every floor on the page.
const subscribers = new Set<(t: number) => void>()
let frame = 0
const tick = (t: number) => {
  subscribers.forEach((f) => f(t))
  frame = subscribers.size ? requestAnimationFrame(tick) : 0
}
function onFrame(f: (t: number) => void) {
  subscribers.add(f)
  if (!frame) frame = requestAnimationFrame(tick)
  return () => {
    subscribers.delete(f)
  }
}

// The ground is drawn in true perspective: a row at depth z sits NEAR / z of the way down from
// the horizon. Rows are STEP apart in depth and slide toward the viewer one STEP per period,
// so the grid seems to travel forward. Rows fade with distance, so the crowd near the horizon
// stays faint and none pops up there.
const NEAR = 1
const STEP = 0.55
const ROWS = 18
const FAR = NEAR + STEP * ROWS
const PERIOD_MS = 1200

function rowAt(j: number, phase: number) {
  const z = NEAR + (j - phase) * STEP
  return { down: NEAR / z, opacity: Math.min(1, Math.max(0, ((FAR - z) / (FAR - NEAR)) * 1.5)) }
}

/**
 * Neon perspective grid under a glowing horizon line: the backdrop of the hero and of cards
 * without a picture. `horizon` is the line's height as a share of the box, from the top.
 * The rows move toward the viewer unless the visitor asked for reduced motion.
 */
export function Floor({
  horizon = 0.6,
  className = '',
  lines = 22,
  intensity = 1,
  glow = true,
  speed = 1,
}: {
  horizon?: number
  className?: string
  lines?: number
  intensity?: number
  glow?: boolean
  speed?: number
}) {
  const id = useId().replace(/:/g, '')
  const root = useRef<HTMLDivElement>(null)
  const rowsRef = useRef<SVGGElement>(null)
  const W = 1000
  const H = 1000
  const hy = horizon * H
  const vx = W / 2
  const below = H - hy
  // Vertical rails fan out from the vanishing point and stay put; only the rows move.
  const rails = Array.from({ length: lines * 2 + 1 }, (_, k) => k - lines)
  const rows = Array.from({ length: ROWS + 1 }, (_, j) => rowAt(j, 0))

  useEffect(() => {
    const el = root.current
    const g = rowsRef.current
    if (!el || !g || speed <= 0) return
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    let visible = true
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting
    })
    io.observe(el)
    const period = PERIOD_MS / speed
    const stop = onFrame((t) => {
      if (!visible) return
      const phase = (t % period) / period
      const kids = g.children
      for (let j = 0; j < kids.length; j++) {
        const r = rowAt(j, phase)
        const y = String(hy + below * r.down)
        kids[j].setAttribute('y1', y)
        kids[j].setAttribute('y2', y)
        kids[j].setAttribute('stroke-opacity', r.opacity.toFixed(3))
      }
    })
    return () => {
      stop()
      io.disconnect()
    }
  }, [hy, below, speed])

  return (
    <div ref={root} aria-hidden="true" className={`pointer-events-none absolute inset-0 overflow-hidden ${className}`}>
      {glow && (
        <div
          className="absolute inset-0"
          style={{
            background: `radial-gradient(120% 70% at 50% ${horizon * 100}%, rgb(var(--accent-rgb) / ${0.24 * intensity}) 0%, rgb(var(--accent-rgb) / ${0.07 * intensity}) 35%, transparent 70%)`,
          }}
        />
      )}
      <svg className="absolute inset-0 h-full w-full" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
        <defs>
          <linearGradient id={`fade${id}`} x1="0" y1={hy} x2="0" y2={H} gradientUnits="userSpaceOnUse">
            <stop offset="0" style={{ stopColor: 'var(--color-accent)', stopOpacity: 0.5 * intensity }} />
            <stop offset="0.55" style={{ stopColor: 'var(--color-accent)', stopOpacity: 0.22 * intensity }} />
            <stop offset="1" style={{ stopColor: 'var(--color-accent)', stopOpacity: 0.06 * intensity }} />
          </linearGradient>
          <linearGradient id={`sky${id}`} x1="0" y1="0" x2="0" y2={hy} gradientUnits="userSpaceOnUse">
            <stop offset="0" style={{ stopColor: 'var(--color-accent)', stopOpacity: 0 }} />
            <stop offset="1" style={{ stopColor: 'var(--color-accent)', stopOpacity: 0.1 * intensity }} />
          </linearGradient>
        </defs>
        <rect x="0" y="0" width={W} height={hy} fill={`url(#sky${id})`} />
        <g stroke={`url(#fade${id})`} strokeWidth="1" fill="none">
          {rails.map((k) => (
            <line key={k} x1={vx + k * 8} y1={hy} x2={vx + k * 120} y2={H} vectorEffect="non-scaling-stroke" />
          ))}
        </g>
        <g ref={rowsRef} stroke={`url(#fade${id})`} strokeWidth="1" fill="none">
          {rows.map((r, j) => (
            <line key={j} x1="0" y1={hy + below * r.down} x2={W} y2={hy + below * r.down} strokeOpacity={r.opacity} vectorEffect="non-scaling-stroke" />
          ))}
        </g>
      </svg>
      <div className="glow-line absolute inset-x-0 h-[2px]" style={{ top: `${horizon * 100}%`, opacity: 0.9 * Math.min(1, intensity) }} />
    </div>
  )
}
