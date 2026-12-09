import { mulberry32 } from '../lib/rng'

const PALETTES: [string, string, string][] = [
  ['#1b1b1b', '#3a3a3a', '#f3f3f3'],
  ['#0f2a24', '#1f6f5c', '#c8ffe9'],
  ['#2a1206', '#a43d0c', '#ffd2b5'],
  ['#14123a', '#4b3fd1', '#e1dcff'],
  ['#2f2a05', '#b59b12', '#fff6c2'],
  ['#2b0b1c', '#b02a6a', '#ffd1e6'],
  ['#06202f', '#1777a8', '#cdeeff'],
  ['#efe9df', '#cfc3ae', '#1b1b1b'],
]

/** Generated cover art for an index without an uploaded picture. */
function Generated({ seed, ticker }: { seed: number; ticker: string }) {
  const r = mulberry32(seed)
  const [bg, mid, fg] = PALETTES[Math.floor(r() * PALETTES.length)]
  const kind = Math.floor(r() * 4)
  const teeth = 10 + Math.floor(r() * 10)
  const id = `g${seed}`
  const letter = ticker.slice(0, 1)
  const gear = () => {
    const pts: string[] = []
    const R = 34
    const r0 = 27
    for (let i = 0; i < teeth; i++) {
      const a0 = (i / teeth) * Math.PI * 2
      const a1 = ((i + 0.8) / teeth) * Math.PI * 2
      pts.push(`${50 + r0 * Math.cos(a0)},${50 + r0 * Math.sin(a0)}`)
      pts.push(`${50 + R * Math.cos(a1)},${50 + R * Math.sin(a1)}`)
      pts.push(`${50 + r0 * Math.cos(a1)},${50 + r0 * Math.sin(a1)}`)
    }
    return pts.join(' ')
  }
  return (
    <svg viewBox="0 0 100 100" className="h-full w-full" aria-hidden="true">
      <defs>
        <radialGradient id={id} cx="35%" cy="30%" r="90%">
          <stop offset="0" stopColor={mid} />
          <stop offset="1" stopColor={bg} />
        </radialGradient>
      </defs>
      <rect width="100" height="100" fill={`url(#${id})`} />
      {kind === 0 && <polygon points={gear()} fill="none" stroke={fg} strokeOpacity="0.85" strokeWidth="2" strokeLinejoin="round" />}
      {kind === 1 &&
        [0, 1, 2, 3].map((i) => <circle key={i} cx="50" cy="50" r={12 + i * 9} fill="none" stroke={fg} strokeOpacity={0.75 - i * 0.15} strokeWidth="1.6" strokeDasharray={i % 2 ? '4 3' : undefined} />)}
      {kind === 2 &&
        Array.from({ length: 9 }, (_, i) => <rect key={i} x={-20 + i * 16} y="-20" width="6" height="150" fill={fg} opacity="0.12" transform="rotate(35 50 50)" />)}
      {kind === 3 && <circle cx="50" cy="50" r="30" fill={fg} opacity="0.14" />}
      <text x="50" y="50" dy="0.35em" textAnchor="middle" fill={fg} fontFamily="Archivo Variable, Arial Black, sans-serif" fontStyle="italic" fontWeight="900" fontSize={kind === 0 ? 30 : 46}>
        {letter}
      </text>
    </svg>
  )
}

export function TokenArt({ image, seed, ticker, className = '' }: { image?: string; seed: number; ticker: string; className?: string }) {
  return (
    <div className={`overflow-hidden bg-card-2 ${className}`}>
      {image ? <img src={image} alt="" className="h-full w-full object-cover" /> : <Generated seed={seed} ticker={ticker} />}
    </div>
  )
}
