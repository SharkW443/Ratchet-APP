import './lib/translateSafe'
import { StrictMode, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { createHashRouter, RouterProvider } from 'react-router-dom'
import './index.css'
import { Crash } from './components/Crash'
import { AppGate } from './components/Countdown'
import { Layout } from './components/Layout'
import { Empty } from './components/ui'
import { startLiveMarket } from './lib/store'
import { Home } from './pages/Home'

/** A page loaded on first visit, so the first download carries only the home page. */
const page = <M,>(load: () => Promise<M>, name: keyof M) => async () => ({ Component: (await load())[name] as ComponentType })

// A link copied from the end of a sentence carries its full stop ("#/safe."): open the page anyway.
if (/^#\/[^?]*[.,;:!)]+$/.test(window.location.hash)) window.history.replaceState(null, '', window.location.hash.replace(/[.,;:!)]+$/, ''))

// Hash routing keeps every page reachable from any static host without rewrites.
const router = createHashRouter([
  {
    element: <Layout />,
    errorElement: <Crash />,
    children: [
      {
        // a page that throws shows Crash inside the layout, with the header still there
        errorElement: <Crash />,
        children: [
          { path: '/', element: <Home /> },
          { path: '/docs', lazy: page(() => import('./pages/Docs'), 'Docs') },
          // the multisig's owners approve here; open before the app opens
          { path: '/safe', lazy: page(() => import('./pages/Safe'), 'Safe') },
          {
            // the app's own pages show a countdown until it opens; the home page and the docs never do
            element: <AppGate />,
            children: [
          { path: '/explore', lazy: page(() => import('./pages/Explore'), 'Explore') },
          { path: '/explore/:chain/:id', lazy: page(() => import('./pages/PoolReport'), 'PoolReport') },
          { path: '/indexes', lazy: page(() => import('./pages/Indexes'), 'Indexes') },
          { path: '/indexes/new', lazy: page(() => import('./pages/IndexBuild'), 'IndexBuild') },
          { path: '/indexes/:chain/:id', lazy: page(() => import('./pages/IndexPage'), 'IndexPage') },
          { path: '/pools', lazy: page(() => import('./pages/Pools'), 'Pools') },
          // $RATCHET's own pool: the treasury's market making there, and deposits from a wallet
          { path: '/pool/ratchet', lazy: page(() => import('./pages/RatchetPool'), 'RatchetPool') },
          { path: '/pool/:id', lazy: page(() => import('./pages/Pool'), 'Pool') },
          { path: '/agent', lazy: page(() => import('./pages/Agent'), 'Agent') },
          { path: '/fleet', lazy: page(() => import('./pages/Fleet'), 'Fleet') },
          { path: '/propamm', lazy: page(() => import('./pages/PropAmm'), 'PropAmm') },
          { path: '/burn', lazy: page(() => import('./pages/Burn'), 'Burn') },
            ],
          },
          { path: '*', element: <div className="pt-10"><Empty title="Page not found" /></div> },
        ],
      },
    ],
  },
])

// Building the dashboard takes a moment; let the loading text paint first.
requestAnimationFrame(() =>
  setTimeout(() => {
    startLiveMarket()
    // Keeps the dashboard opening while the server restarts on a deploy (public/sw.js).
    if (import.meta.env.PROD && 'serviceWorker' in navigator) void navigator.serviceWorker.register('./sw.js').catch(() => undefined)
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <RouterProvider router={router} />
      </StrictMode>,
    )
  }),
)
