import { useEffect, useMemo, useRef, useState } from 'react'
import { fmtDateTime, fmtPrice, fmtUsd } from '../lib/format'
import type { PricePoint } from '../lib/world'

interface Candle {
  t: number
  o: number
  h: number
  l: number
  c: number
  v: number
  traded: boolean
}

function buildCandles(history: PricePoint[], interval: number, count: number, now: number, createdAt: number): Candle[] {
  const endB = Math.floor(now / interval)
  const startB = Math.max(Math.floor(createdAt / interval), endB - count + 1)
  const startT = startB * interval
  // First point at or after the window, and the last price before it.
  let lo = 0
  let hi = history.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (history[mid].t < startT) lo = mid + 1
    else hi = mid
  }
  let i = lo
  let prev = i > 0 ? history[i - 1].p : history[0].p
  const out: Candle[] = []
  for (let b = startB; b <= endB; b++) {
    const end = (b + 1) * interval
    const c: Candle = { t: b * interval, o: prev, h: prev, l: prev, c: prev, v: 0, traded: false }
    while (i < history.length && history[i].t < end) {
      const p = history[i].p
      c.h = Math.max(c.h, p)
      c.l = Math.min(c.l, p)
      c.c = p
      c.v += history[i].v
      c.traded = c.traded || history[i].v > 0
      i++
    }
    prev = c.c
    out.push(c)
  }
  return out
}

export type ChartMode = 'candles' | 'line'

export interface Band {
  lo: number
  hi: number
  /** Extra price levels drawn inside the band, e.g. rung edges. */
  levels?: number[]
  label?: string
}

/** Price chart: candles (or a line) with a volume panel, crosshair, tooltip and an optional range band. */
export function CandleChart({
  history,
  start,
  interval,
  now,
  mode,
  band,
  fmt = fmtPrice,
  label = 'Price',
}: {
  history: PricePoint[]
  start: number
  interval: number
  now: number
  mode: ChartMode
  band?: Band
  fmt?: (n: number) => string
  label?: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [hover, setHover] = useState<number | null>(null)

  useEffect(() => {
    const el = box.current
    if (!el) return
    const chartResize = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }))
    chartResize.observe(el)
    return () => chartResize.disconnect()
  }, [])

  const axisW = size.w < 520 ? 66 : 80
  const plotW = Math.max(0, size.w - axisW)
  const slot = 9
  const count = Math.max(12, Math.min(140, Math.floor(plotW / slot)))
  // history is mutated in place by the live market, so its length is part of the key.
  const len = history.length
  const candles = useMemo(() => (len ? buildCandles(history, interval, count, now, start) : []), [history, len, interval, count, now, start])

  const top = 14
  const bottom = 26
  const plotH = Math.max(0, size.h - top - bottom)
  const volH = plotH * 0.18
  const priceH = plotH - volH - 10
  let max = -Infinity
  let min = Infinity
  let vmax = 0
  for (const c of candles) {
    max = Math.max(max, c.h)
    min = Math.min(min, c.l)
    vmax = Math.max(vmax, c.v)
  }
  // Keep the band in view unless it is far away from the price action.
  if (band) {
    if (band.hi < max * 4) max = Math.max(max, band.hi)
    if (band.lo > min / 4) min = Math.min(min, band.lo)
  }
  const pad = (max - min) * 0.08 || max * 0.05
  max += pad
  min = Math.max(0, min - pad)
  const step = plotW / candles.length
  const x = (k: number) => k * step + step / 2
  const y = (v: number) => top + (1 - (v - min) / (max - min || 1)) * priceH
  const volBase = top + plotH
  const bodyW = Math.max(1.5, Math.min(10, step * 0.62))

  const ticks = 4
  const yTicks = Array.from({ length: ticks + 1 }, (_, k) => min + ((max - min) * k) / ticks)
  const xEvery = Math.max(1, Math.round(candles.length / (size.w < 520 ? 3 : 5)))
  const timeLabel = (t: number) =>
    interval >= 4 * 3_600_000
      ? new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      : new Date(t).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })

  const h = hover != null ? candles[hover] : null
  const linePath = candles.map((c, k) => `${k ? 'L' : 'M'}${x(k).toFixed(1)},${y(c.c).toFixed(1)}`).join('')

  return (
    <div className="relative h-[340px] w-full select-none sm:h-[380px]" ref={box}>
      {size.w > 0 && (
        <svg
          width={size.w}
          height={size.h}
          className="absolute inset-0"
          onMouseLeave={() => setHover(null)}
          onMouseMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            const k = Math.floor((e.clientX - r.left) / step)
            setHover(k >= 0 && k < candles.length ? k : null)
          }}
          role="img"
          aria-label={`${label} chart, last close ${fmt(candles[candles.length - 1]?.c ?? 0)}`}
        >
          {band && (
            <g>
              <rect x={0} width={plotW} y={Math.max(top, y(band.hi))} height={Math.max(0, Math.min(top + priceH, y(band.lo)) - Math.max(top, y(band.hi)))} fill="var(--color-accent)" opacity={0.07} />
              {[band.lo, band.hi, ...(band.levels ?? [])].map((v, k) =>
                y(v) >= top && y(v) <= top + priceH ? <line key={k} x1={0} x2={plotW} y1={y(v)} y2={y(v)} stroke="var(--color-accent)" strokeOpacity={k < 2 ? 0.55 : 0.25} strokeDasharray={k < 2 ? '6 4' : '2 4'} /> : null,
              )}
              {band.label && y(band.hi) >= top && (
                <text x={8} y={y(band.hi) - 6} fill="var(--color-accent)" fontSize="10" fontFamily="var(--font-mono)" letterSpacing="0.06em">
                  {band.label}
                </text>
              )}
            </g>
          )}
          {yTicks.map((v, k) => (
            <g key={k}>
              <line x1={0} x2={plotW} y1={y(v)} y2={y(v)} stroke="var(--color-line)" strokeDasharray="2 4" />
              <text x={plotW + 8} y={y(v)} dy="0.32em" fill="var(--color-dim)" fontSize="11" fontFamily="var(--font-mono)">
                {fmt(v)}
              </text>
            </g>
          ))}
          {candles.map((c, k) =>
            k % xEvery === 0 ? (
              <text key={c.t} x={Math.max(18, x(k))} y={size.h - 8} textAnchor="middle" fill="var(--color-dim)" fontSize="11" fontFamily="var(--font-mono)">
                {timeLabel(c.t)}
              </text>
            ) : null,
          )}
          {/* volume panel */}
          {candles.map((c, k) =>
            c.v > 0 ? (
              <rect
                key={`v${c.t}`}
                x={x(k) - bodyW / 2}
                width={bodyW}
                y={volBase - (c.v / vmax) * volH}
                height={Math.max(1, (c.v / vmax) * volH)}
                fill={c.c >= c.o ? 'var(--color-up)' : 'var(--color-down)'}
                opacity={0.28}
                rx={1}
              />
            ) : null,
          )}
          {mode === 'line' ? (
            <>
              <path d={`${linePath}L${x(candles.length - 1)},${top + priceH}L${x(0)},${top + priceH}Z`} fill="var(--color-accent)" opacity={0.1} />
              <path d={linePath} fill="none" stroke="var(--color-accent)" strokeWidth={2} strokeLinejoin="round" />
            </>
          ) : (
            candles.map((c, k) => {
              const up = c.c >= c.o
              const col = !c.traded ? 'var(--color-dim)' : up ? 'var(--color-up)' : 'var(--color-down)'
              const yo = y(c.o)
              const yc = y(c.c)
              return (
                <g key={c.t}>
                  <line x1={x(k)} x2={x(k)} y1={y(c.h)} y2={y(c.l)} stroke={col} strokeWidth={1} />
                  <rect x={x(k) - bodyW / 2} width={bodyW} y={Math.min(yo, yc)} height={Math.max(1, Math.abs(yc - yo))} fill={col} rx={1} />
                </g>
              )
            })
          )}
          {/* last value marker */}
          {candles.length > 0 && (
            <g>
              <line x1={0} x2={plotW} y1={y(candles[candles.length - 1].c)} y2={y(candles[candles.length - 1].c)} stroke="var(--color-accent)" strokeDasharray="3 3" opacity={0.6} />
              <rect x={plotW + 2} y={y(candles[candles.length - 1].c) - 10} width={axisW - 4} height={20} rx={4} fill="var(--color-accent)" />
              <text x={plotW + 8} y={y(candles[candles.length - 1].c)} dy="0.32em" fill="var(--color-accent-ink)" fontSize="11" fontWeight="600" fontFamily="var(--font-mono)">
                {fmt(candles[candles.length - 1].c)}
              </text>
            </g>
          )}
          {h && hover != null && (
            <g pointerEvents="none">
              <line x1={x(hover)} x2={x(hover)} y1={top} y2={volBase} stroke="var(--color-muted)" strokeDasharray="3 3" />
              <circle cx={x(hover)} cy={y(h.c)} r={4} fill="var(--color-ink)" stroke="var(--color-card)" strokeWidth={2} />
            </g>
          )}
        </svg>
      )}
      {h && (
        <div className="pointer-events-none absolute left-2 top-2 rounded-lg border border-line-2 bg-card-2/95 px-3 py-2 font-mono text-[11px] leading-relaxed text-muted shadow-lg">
          <div className="text-ink">{fmtDateTime(h.t)}</div>
          <div>
            O <span className="text-ink">{fmt(h.o)}</span> H <span className="text-ink">{fmt(h.h)}</span>
          </div>
          <div>
            L <span className="text-ink">{fmt(h.l)}</span> C <span className={h.c >= h.o ? 'text-up' : 'text-down'}>{fmt(h.c)}</span>
          </div>
          <div>
            Vol <span className="text-ink">{fmtUsd(h.v)}</span>
          </div>
        </div>
      )}
    </div>
  )
}
