// What the site, the chat and the API call an index: its number on the current launcher (3), or
// v1-<number> for an index on the first launcher once a newer one is live. No imports: the server
// reads this file too.

/** A key the API takes: 3, or v1-0. */
export const INDEX_KEY = /^(v1-)?\d{1,9}$/

/** Reads a key: which launcher (the first, or the current one) and the index number on it. */
export function parseIndexKey(v: unknown): { first: boolean; id: number } | null {
  const s = String(v ?? '').trim()
  if (!INDEX_KEY.test(s)) return null
  return { first: s.startsWith('v1-'), id: Number(s.replace(/^v1-/, '')) }
}

/** The key of an index for links and the API. */
export const indexKey = (x: { id: number; key?: string }) => x.key ?? String(x.id)

/** Whether an index is on the first launcher. */
export const onFirstLauncher = (x: { key?: string }) => Boolean(x.key?.startsWith('v1-'))
