import { Flame, Droplets, User, Users } from 'lucide-react'
import type { FeeSplit } from '../lib/engine'

const PARTS = [
  { key: 'holders', label: 'Holders', color: 'var(--color-split-holders)', Icon: Users },
  { key: 'creator', label: 'Creator', color: 'var(--color-split-creator)', Icon: User },
  { key: 'burn', label: 'Burn', color: 'var(--color-split-burn)', Icon: Flame },
  { key: 'liquidity', label: 'Liquidity', color: 'var(--color-split-liquidity)', Icon: Droplets },
] as const

export const SPLIT_PARTS = PARTS

/** Small tile showing where the creator's 70% of each fee goes. */
export function SplitBadge({ split, size = 28 }: { split: FeeSplit; size?: number }) {
  const active = PARTS.filter((p) => split[p.key] > 0)
  const main = active.reduce((a, b) => (split[b.key] > split[a.key] ? b : a), active[0])
  const title = active.map((p) => `${p.label} ${split[p.key]}%`).join(' · ')
  return (
    <span className="relative inline-flex shrink-0 overflow-hidden rounded-md" style={{ width: size, height: size }} title={title} aria-label={`Fee split: ${title}`}>
      {active.map((p) => (
        <span key={p.key} style={{ width: `${split[p.key]}%`, background: p.color, opacity: 0.55 }} />
      ))}
      <span className="absolute inset-0 flex items-center justify-center text-[#151515]">
        <main.Icon size={size * 0.5} strokeWidth={2.4} />
      </span>
    </span>
  )
}
