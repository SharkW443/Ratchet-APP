// The fair price the prop AMM quotes around: Binance's best bid and ask for the gas coin against
// USDT, streamed over Binance's public market-data WebSocket, with a REST poll while the stream is
// down. Binance's main endpoints are geo-blocked from some hosts; the *.binance.vision mirrors
// serve the same public data.

const WS = (symbol: string) => `wss://data-stream.binance.vision/ws/${symbol.toLowerCase()}@bookTicker`
const REST = (symbol: string) => `https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=${symbol}`

export class FairFeed {
  /** Mid of Binance's best bid and ask, in dollars. */
  mid = 0
  /** Binance's own spread, in basis points. */
  spreadBps = 0
  /** When the price last changed or was confirmed, ms. */
  at = 0
  source: 'stream' | 'poll' | 'none' = 'none'
  updates = 0
  private ws?: WebSocket
  private retry = 0
  private poll?: ReturnType<typeof setInterval>
  private watchdog?: ReturnType<typeof setInterval>
  private stopped = false

  readonly symbol: string
  constructor(symbol: string) {
    this.symbol = symbol
  }

  start() {
    this.stopped = false
    this.connect()
    // Fall back to polling whenever the stream has been quiet for 3 s; stop once it is back.
    this.watchdog = setInterval(() => {
      const quiet = Date.now() - this.lastStream > 3_000
      if (quiet && !this.poll) this.poll = setInterval(() => void this.fetchOnce(), 1_000)
      if (!quiet && this.poll) {
        clearInterval(this.poll)
        this.poll = undefined
      }
    }, 1_000)
  }

  stop() {
    this.stopped = true
    clearInterval(this.watchdog)
    clearInterval(this.poll)
    this.poll = undefined
    try {
      this.ws?.close()
    } catch {}
  }

  /** Seconds the price has gone unconfirmed. Binance only streams changes, so an open stream that
   *  spoke in the last 30 s still vouches for the price; otherwise the last poll does. */
  age(now = Date.now()) {
    if (!this.at) return Infinity
    if (this.ws?.readyState === WebSocket.OPEN && now - this.lastStream < 30_000) return 0
    return (now - this.at) / 1000
  }

  private lastStream = 0

  private set(bid: number, ask: number, source: 'stream' | 'poll') {
    if (!(bid > 0) || !(ask >= bid)) return
    this.mid = (bid + ask) / 2
    this.spreadBps = ((ask - bid) / this.mid) * 1e4
    this.at = Date.now()
    this.source = source
    this.updates++
  }

  private connect() {
    if (this.stopped) return
    let ws: WebSocket
    try {
      ws = new WebSocket(WS(this.symbol))
    } catch {
      this.reconnect()
      return
    }
    this.ws = ws
    ws.onopen = () => {
      this.retry = 0
    }
    ws.onmessage = (e) => {
      try {
        const m = JSON.parse(String(e.data)) as { b?: string; a?: string }
        this.lastStream = Date.now()
        this.set(Number(m.b), Number(m.a), 'stream')
      } catch {}
    }
    ws.onclose = () => this.reconnect()
    ws.onerror = () => {
      try {
        ws.close()
      } catch {}
    }
  }

  private reconnecting = false
  private reconnect() {
    if (this.stopped || this.reconnecting) return
    this.reconnecting = true
    const wait = Math.min(30_000, 1_000 * 2 ** Math.min(5, this.retry++))
    setTimeout(() => {
      this.reconnecting = false
      this.connect()
    }, wait)
  }

  private async fetchOnce() {
    try {
      const res = await fetch(REST(this.symbol), { signal: AbortSignal.timeout(2_500) })
      if (!res.ok) return
      const j = (await res.json()) as { bidPrice: string; askPrice: string }
      // a stream message may have landed meanwhile; it is fresher
      if (Date.now() - this.lastStream > 3_000) this.set(Number(j.bidPrice), Number(j.askPrice), this.ws?.readyState === WebSocket.OPEN ? 'stream' : 'poll')
    } catch {}
  }
}

// Hyperliquid's best bid and ask for a perpetual, for the shadow price source only (hlShadow.ts): the
// public WebSocket's bbo channel, a ping every 30 s (it closes a quiet socket after 60 s), and a REST
// read of the book once a second while the socket has been quiet for 3 s. Everything here is best
// effort: a failure only leaves the price stale, and nothing waits on it.
const HL_WS = 'wss://api.hyperliquid.xyz/ws'
const HL_INFO = 'https://api.hyperliquid.xyz/info'

export class HyperliquidFeed {
  mid = 0
  /** When the price last arrived, ms. */
  at = 0
  /** When anything last arrived on the socket (a pong included), ms. */
  heard = 0
  updates = 0
  private ws?: WebSocket
  private retry = 0
  private timers: ReturnType<typeof setInterval>[] = []
  private polling = false
  private stopped = false

  readonly coin: string
  constructor(coin: string) {
    this.coin = coin
  }

  start() {
    this.stopped = false
    this.connect()
    this.timers.push(
      setInterval(() => {
        try {
          if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ method: 'ping' }))
        } catch {}
      }, 30_000),
    )
    this.timers.push(
      setInterval(() => {
        if (Date.now() - this.at > 3_000) void this.fetchOnce()
      }, 1_000),
    )
  }

  stop() {
    this.stopped = true
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    try {
      this.ws?.close()
    } catch {}
  }

  /** Seconds since the price last arrived. */
  age(now = Date.now()) {
    return this.at ? (now - this.at) / 1000 : Infinity
  }

  private set(bid: number, ask: number) {
    if (!(bid > 0) || !(ask >= bid)) return
    this.mid = (bid + ask) / 2
    this.at = Date.now()
    this.updates++
  }

  private connect() {
    if (this.stopped) return
    let ws: WebSocket
    try {
      ws = new WebSocket(HL_WS)
    } catch {
      this.reconnect()
      return
    }
    this.ws = ws
    ws.onopen = () => {
      this.retry = 0
      try {
        ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'bbo', coin: this.coin } }))
      } catch {}
    }
    ws.onmessage = (e) => {
      try {
        this.heard = Date.now()
        const m = JSON.parse(String(e.data)) as { channel?: string; data?: { coin?: string; bbo?: ({ px: string } | null)[] } }
        if (m.channel !== 'bbo' || m.data?.coin !== this.coin) return
        const [b, a] = m.data.bbo ?? []
        if (b && a) this.set(Number(b.px), Number(a.px))
      } catch {}
    }
    ws.onclose = () => this.reconnect()
    ws.onerror = () => {
      try {
        ws.close()
      } catch {}
    }
  }

  private reconnecting = false
  private reconnect() {
    if (this.stopped || this.reconnecting) return
    this.reconnecting = true
    const wait = Math.min(30_000, 1_000 * 2 ** Math.min(5, this.retry++))
    setTimeout(() => {
      this.reconnecting = false
      this.connect()
    }, wait)
  }

  private async fetchOnce() {
    if (this.polling || this.stopped) return
    this.polling = true
    try {
      const res = await fetch(HL_INFO, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'l2Book', coin: this.coin }), signal: AbortSignal.timeout(2_500) })
      if (!res.ok) return
      const j = (await res.json()) as { levels?: { px: string }[][] }
      const bid = j.levels?.[0]?.[0]?.px
      const ask = j.levels?.[1]?.[0]?.px
      // a socket message may have landed meanwhile; it is fresher
      if (bid && ask && Date.now() - this.at > 3_000) this.set(Number(bid), Number(ask))
    } catch {
    } finally {
      this.polling = false
    }
  }
}
