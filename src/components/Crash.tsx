import { RotateCcw } from 'lucide-react'
import { isRouteErrorResponse, Link, useRouteError } from 'react-router-dom'

const RELOADED = 'ratchet:reloaded-for-new-build'

/** Shown in place of a page that threw while rendering, instead of the router's raw error. */
export function Crash() {
  const e = useRouteError()
  const msg = isRouteErrorResponse(e) ? `${e.status} ${e.statusText}` : e instanceof Error ? e.message : String(e)
  // After a deploy the page files have new names. A tab opened before it asks for the old ones:
  // reload once to get the new build instead of showing an error.
  if (/dynamically imported module|Importing a module script failed|error loading dynamically/i.test(msg) && !sessionStorage.getItem(RELOADED)) {
    sessionStorage.setItem(RELOADED, '1')
    window.location.reload()
    return null
  }
  return (
    <div className="mx-auto max-w-xl pt-16">
      <div className="rounded-2xl border border-line-2 px-6 py-12 text-center">
        <p className="label">
          Ratchet / <span className="text-accent">Error</span>
        </p>
        <p className="mt-4 text-xl font-medium">This page stopped working</p>
        <p className="mt-2 text-sm text-muted">Nothing was sent from your wallet. Reload to carry on.</p>
        <div className="mt-6 flex justify-center gap-2">
          <button className="btn btn-accent" onClick={() => window.location.reload()}>
            <RotateCcw size={15} /> Reload
          </button>
          <Link to="/" className="btn btn-ghost" onClick={() => setTimeout(() => window.location.reload())}>
            Home
          </Link>
        </div>
        <p className="mt-6 break-words font-mono text-[11px] text-dim">{msg}</p>
      </div>
    </div>
  )
}
