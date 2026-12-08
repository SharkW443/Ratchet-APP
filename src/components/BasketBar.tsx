import { getAsset } from '../lib/assets'
import type { BasketItem } from '../lib/engine'
import { AssetIcon } from './AssetIcon'

/** The index's pools as one bar: each segment is an asset sized by its weight. */
export function BasketBar({
  basket,
  height = 30,
  showPct = false,
  rounded = '',
  iconSize = 16,
}: {
  basket: BasketItem[]
  height?: number
  showPct?: boolean
  rounded?: string
  iconSize?: number
}) {
  return (
    <div className={`flex w-full overflow-hidden ${rounded}`} style={{ height, gap: 2 }} role="img" aria-label={basket.map((b) => `${b.asset} ${b.weight.toFixed(1)}%`).join(', ')}>
      {basket.map((b) => {
        const a = getAsset(b.asset)
        return (
          <div key={b.asset} className="hatch flex items-center justify-center gap-1.5 overflow-hidden" style={{ width: `${b.weight}%`, background: a.color, color: a.ink }}>
            <AssetIcon symbol={b.asset} size={iconSize} />
            {showPct && b.weight >= 28 && <span className="font-mono text-[11px] font-medium num">{b.weight.toFixed(1)}%</span>}
          </div>
        )
      })}
    </div>
  )
}
