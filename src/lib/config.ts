// Everything that names the product, its token or its venues lives here.
export const APP_NAME = 'Ratchet'
export const TOKEN = 'RATCHET'
/** Where $RATCHET launches. Set LAUNCH_URL once the launch page exists. */
export const LAUNCH_VENUE = 'QHooks'
export const LAUNCH_URL = ''
/** The project's X profile. The footer link shows once this is set. */
export const X_URL = ''
/** Inboxes shown on the home page and in the footer. */
export const CONTACTS: { label: string; note: string; email: string }[] = [
  { label: 'Contact', note: 'Partnerships, press and anything else', email: 'contact@ratchet.lat' },
  { label: 'Support', note: 'Help with the app, a wallet or a transaction', email: 'support@ratchet.lat' },
  { label: 'Security', note: 'Report a vulnerability privately', email: 'security@ratchet.lat' },
]
/** Endpoint of the server that relays agent chat to the Claude API (see server/). */
export const AGENT_API = "./api/agent"
/** When the app opens to the public; until then the app's pages wait (home and docs stay open).
 *  null: "coming soon" with no date, until the $RATCHET contract is out. VITE_OPENS_AT sets a date at build. */
const OPENS = import.meta.env.VITE_OPENS_AT || ''
export const OPENS_AT: number | null = OPENS ? Date.parse(OPENS) : null
