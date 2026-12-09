import './lib/translateSafe'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createHashRouter, RouterProvider } from 'react-router-dom'
import './index.css'
import { Crash } from './components/Crash'
import { OpeningGate } from './components/Countdown'
import { Layout } from './components/Layout'
import { Empty } from './components/ui'
import { startLiveMarket } from './lib/store'
import { Agent } from './pages/Agent'
import { Burn } from './pages/Burn'
import { Docs } from './pages/Docs'
import { Explore } from './pages/Explore'
import { Home } from './pages/Home'
import { IndexBuild } from './pages/IndexBuild'
import { IndexPage } from './pages/IndexPage'
import { Indexes } from './pages/Indexes'
import { Pool } from './pages/Pool'
import { PoolReport } from './pages/PoolReport'
import { Pools } from './pages/Pools'
import { PropAmm } from './pages/PropAmm'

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
          { path: '/explore', element: <Explore /> },
          { path: '/explore/:chain/:id', element: <PoolReport /> },
          { path: '/indexes', element: <Indexes /> },
          { path: '/indexes/new', element: <IndexBuild /> },
          { path: '/indexes/:chain/:id', element: <IndexPage /> },
          { path: '/pools', element: <Pools /> },
          { path: '/pool/:id', element: <Pool /> },
          { path: '/agent', element: <Agent /> },
          { path: '/propamm', element: <PropAmm /> },
          { path: '/burn', element: <Burn /> },
          { path: '/docs', element: <Docs /> },
          { path: '*', element: <div className="pt-10"><Empty title="Page not found" /></div> },
        ],
      },
    ],
  },
])

// Replaying 21 days of agent history takes a moment; let the loading text paint first.
requestAnimationFrame(() =>
  setTimeout(() => {
    startLiveMarket()
    // Keeps the dashboard opening while the server restarts on a deploy (public/sw.js).
    if (import.meta.env.PROD && 'serviceWorker' in navigator) void navigator.serviceWorker.register('./sw.js').catch(() => undefined)
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <OpeningGate>
          <RouterProvider router={router} />
        </OpeningGate>
      </StrictMode>,
    )
  }),
)
