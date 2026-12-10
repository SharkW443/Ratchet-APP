// Where the site's API lives. The pages are also served by a static host on the project's own
// domain (www.ratchet.lat, on Vercel) with no server behind it: there they call the Railway
// server directly, which allows those origins (server/index.ts). Anywhere else, the same origin.
const SERVER = 'https://ratchet-app-production-6caa80d9.up.railway.app'
const host = typeof location === 'undefined' ? '' : location.hostname
export const API = /(^|\.)ratchet\.lat$/.test(host) ? SERVER : '.'
