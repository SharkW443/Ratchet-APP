// Everything that names the product, its token or its venues lives here.
export const APP_NAME = 'Ratchet'
export const TOKEN = 'RATCHET'
/** Where $RATCHET launches. Set LAUNCH_URL once the launch page exists. */
export const LAUNCH_VENUE = 'QHooks'
export const LAUNCH_URL = ''
/** The project's X profile. The footer link shows once this is set. */
export const X_URL = ''
/** Endpoint of the server that relays agent chat to the Claude API (see server/). */
export const AGENT_API = "./api/agent"
/** When the app opens to the public; until then the app's pages wait (home and docs stay open). VITE_OPENS_AT overrides it at build. */
export const OPENS_AT = Date.parse(import.meta.env.VITE_OPENS_AT || '2026-12-10T04:20:00Z')
