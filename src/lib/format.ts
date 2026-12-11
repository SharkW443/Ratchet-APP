const SUB = '₀₁₂₃₄₅₆₇₈₉'

/** Prices of fresh tokens are tiny: $0.0₄2345 reads better than $0.00002345. */
export function fmtPrice(p: number) {
  if (!isFinite(p) || p <= 0) return '$0'
  if (p >= 1) return '$' + p.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })
  if (p >= 0.001) return '$' + p.toPrecision(4)
  const m = p.toFixed(20).match(/^0\.(0+)(\d{4})/)
  if (!m) return '$' + p.toPrecision(4)
  const zeros = m[1].length
  const sub = String(zeros)
    .split('')
    .map((d) => SUB[Number(d)])
    .join('')
  return `$0.0${sub}${m[2].replace(/0+$/, '') || '0'}`
}

export function fmtUsd(n: number, opts: { compact?: boolean } = {}) {
  const compact = opts.compact ?? true
  const sign = n < 0 ? '-' : ''
  const a = Math.abs(n)
  if (compact) {
    if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`
    if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(2)}M`
    if (a >= 1e4) return `${sign}$${(a / 1e3).toFixed(1)}K`
  }
  if (a >= 1) return sign + '$' + a.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })
  if (a === 0) return '$0.00'
  if (a < 0.01) return `${sign}<$0.01`
  return sign + '$' + a.toFixed(2)
}

/** A burned amount: dust smaller than the digits shown reads as 0, not as 0.00100. */
export function fmtBurned(n: number, digits = 2) {
  return n < 10 ** -digits ? '0' : fmtNum(n, digits)
}

export function fmtNum(n: number, digits = 2) {
  const a = Math.abs(n)
  if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B'
  if (a >= 1e6) return (n / 1e6).toFixed(2) + 'M'
  if (a >= 1e4) return (n / 1e3).toFixed(1) + 'K'
  if (a >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: digits })
  if (a === 0) return '0'
  return n.toPrecision(3)
}

/** Amount of an asset, with enough precision for its price. */
export function fmtAmount(n: number, symbol?: string) {
  const s = fmtNum(n, n >= 1000 ? 0 : 4)
  return symbol ? `${s} ${symbol}` : s
}

export function fmtPct(n: number, digits = 1) {
  const v = n * 100
  const s = Math.abs(v) >= 1000 ? fmtNum(Math.abs(v), 0) : Math.abs(v).toFixed(digits)
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${s}%`
}

export function timeAgo(t: number, now: number) {
  const s = Math.max(0, Math.floor((now - t) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  return `${Math.floor(h / 24)}d`
}

export function shortAddr(a: string) {
  return `${a.slice(0, 6)}…${a.slice(-4)}`
}

export function fmtDateTime(t: number) {
  return new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
