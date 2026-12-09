import { useId } from 'react'

/**
 * Orange perspective grid under a glowing horizon line: the backdrop of the hero and of cards
 * without a picture. `horizon` is the line's height as a share of the box, from the top.
 */
export function Floor({ horizon = 0.6, className = '', lines = 22, rows = 9, intensity = 1, glow = true }: { horizon?: number; className?: string; lines?: number; rows?: number; intensity?: number; glow?: boolean }) {
  const id = useId().replace(/:/g, '')
  const W = 1000
  const H = 1000
  const hy = horizon * H
  const vx = W / 2
  const below = H - hy
  // Vertical rails fan out from the vanishing point; horizontal rows get closer near the horizon.
  const rails = Array.from({ length: lines * 2 + 1 }, (_, k) => k - lines)
  const rowYs = Array.from({ length: rows }, (_, k) => hy + below * ((k + 1) / rows) ** 2.1)
  return (
    <div aria-hidden="true" className={`pointer-events-none absolute inset-0 overflow-hidden ${className}`}>
      {glow && (
        <div
          className="absolute inset-0"
          style={{
            background: `radial-gradient(120% 70% at 50% ${horizon * 100}%, rgb(255 106 26 / ${0.26 * intensity}) 0%, rgb(255 106 26 / ${0.08 * intensity}) 35%, transparent 70%)`,
          }}
        />
      )}
      <svg className="absolute inset-0 h-full w-full" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
        <defs>
          <linearGradient id={`fade${id}`} x1="0" y1={hy} x2="0" y2={H} gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#ff6a1a" stopOpacity={0.55 * intensity} />
            <stop offset="0.55" stopColor="#ff6a1a" stopOpacity={0.18 * intensity} />
            <stop offset="1" stopColor="#ff6a1a" stopOpacity={0.04 * intensity} />
          </linearGradient>
          <linearGradient id={`sky${id}`} x1="0" y1="0" x2="0" y2={hy} gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#ff6a1a" stopOpacity="0" />
            <stop offset="1" stopColor="#ff6a1a" stopOpacity={0.12 * intensity} />
          </linearGradient>
        </defs>
        <rect x="0" y="0" width={W} height={hy} fill={`url(#sky${id})`} />
        <g stroke={`url(#fade${id})`} strokeWidth="1" vectorEffect="non-scaling-stroke" fill="none">
          {rails.map((k) => (
            <line key={k} x1={vx + k * 8} y1={hy} x2={vx + k * 120} y2={H} vectorEffect="non-scaling-stroke" />
          ))}
          {rowYs.map((y, k) => (
            <line key={k} x1="0" y1={y} x2={W} y2={y} vectorEffect="non-scaling-stroke" />
          ))}
        </g>
      </svg>
      <div className="glow-line absolute inset-x-0 h-[2px]" style={{ top: `${horizon * 100}%`, opacity: 0.9 * Math.min(1, intensity) }} />
    </div>
  )
}
