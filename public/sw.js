// Keeps the dashboard opening while the agent server restarts (every deploy takes it down for
// about a minute). Network first, always: a reachable server is always what you see. Only when the
// page or a script cannot be fetched, or the host answers with an error page, is the last good copy
// served. The figures themselves are kept by the app (src/lib/store.ts), not here.
const SHELL = 'ratchet-shell-v1'
const ASSETS = 'ratchet-assets-v1'

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => (k.startsWith('ratchet-') || k.startsWith('bellows-')) && k !== SHELL && k !== ASSETS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (req.mode === 'navigate') return e.respondWith(page(req))
  if (url.pathname.includes('/assets/')) return e.respondWith(asset(req))
})

async function page(req) {
  const cache = await caches.open(SHELL)
  try {
    const res = await fetch(req)
    if (!res.ok) throw new Error(String(res.status))
    await cache.put('shell', res.clone())
    void prune(await res.clone().text())
    return res
  } catch {
    return (await cache.match('shell')) ?? fetch(req)
  }
}

/** Built files have content hashes in their names, so a stored copy never goes stale. */
async function asset(req) {
  const cache = await caches.open(ASSETS)
  const hit = await cache.match(req)
  if (hit) return hit
  const res = await fetch(req)
  if (res.ok) await cache.put(req, res.clone())
  return res
}

/** Drops scripts and styles the newest page no longer uses, so the store does not grow with each
 *  deploy. Fonts are kept: the stylesheet, not the page, refers to them. */
async function prune(html) {
  const used = new Set([...html.matchAll(/assets\/[^"'\s)]+/g)].map((m) => m[0]))
  if (!used.size) return
  const cache = await caches.open(ASSETS)
  for (const r of await cache.keys()) {
    const p = new URL(r.url).pathname
    if (/\.(js|css)$/.test(p) && ![...used].some((u) => p.endsWith(u))) await cache.delete(r)
  }
}
