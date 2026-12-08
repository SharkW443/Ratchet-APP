import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createHashRouter, RouterProvider } from 'react-router-dom'
import './index.css'
import { Layout } from './components/Layout'
import { Empty } from './components/ui'
import { startLiveMarket } from './lib/store'
import { Build } from './pages/Build'
import { Coin } from './pages/Coin'
import { Docs } from './pages/Docs'
import { Home } from './pages/Home'
import { Leaderboard } from './pages/Leaderboard'

// Hash routing keeps every page reachable from any static host without rewrites.
const router = createHashRouter([
  {
    element: <Layout />,
    children: [
      { path: '/', element: <Home /> },
      { path: '/build', element: <Build /> },
      { path: '/leaderboard', element: <Leaderboard /> },
      { path: '/docs', element: <Docs /> },
      { path: '/coin/:id', element: <Coin /> },
      { path: '*', element: <div className="pt-10"><Empty title="Page not found" /></div> },
    ],
  },
])

startLiveMarket()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
)
