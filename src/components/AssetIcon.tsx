import { getAsset } from '../lib/assets'

export function AssetIcon({ symbol, size = 20, ring = false }: { symbol: string; size?: number; ring?: boolean }) {
  const a = getAsset(symbol)
  return (
    <span
      title={`${a.name} (${a.symbol})`}
      className={`inline-flex shrink-0 items-center justify-center rounded-full font-semibold ${ring ? 'ring-2 ring-card' : ''}`}
      style={{ width: size, height: size, background: a.color, color: a.ink, fontSize: Math.round(size * 0.52), lineHeight: 1 }}
    >
      {a.glyph}
    </span>
  )
}

export function AssetStack({ symbols, size = 20 }: { symbols: string[]; size?: number }) {
  return (
    <span className="inline-flex items-center">
      {symbols.map((s, i) => (
        <span key={s} style={{ marginLeft: i ? -size * 0.3 : 0 }}>
          <AssetIcon symbol={s} size={size} ring />
        </span>
      ))}
    </span>
  )
}
