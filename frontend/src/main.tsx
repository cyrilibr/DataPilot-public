import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { LazyMotion, MotionConfig, MotionGlobalConfig } from 'motion/react'
import { capture } from './lib/motion'

// Screenshots from a headless browser show every animation at its end state.
if (capture) { MotionGlobalConfig.skipAnimations = true; document.documentElement.classList.add('still') }

// The landing lives at the root; the workspaces live under /app (Vite serves index.html for both in development).
// Each route is its own chunk, so / never loads the workspaces and /app never loads the landing.
const Route = lazy(() => (window.location.pathname.startsWith('/app') ? import('./AppRoot') : import('./landing/Landing')))
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LazyMotion features={() => import('./motion-features').then((m) => m.default)} strict>
      <MotionConfig reducedMotion="user">
        <Suspense fallback={null}><Route /></Suspense>
      </MotionConfig>
    </LazyMotion>
  </StrictMode>,
)
