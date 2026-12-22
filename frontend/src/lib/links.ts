import type { Route } from '../components/workspaces'

/** True only in the single-file offline demo (`npm run build:offline`); the standard build removes every branch behind it. */
export const OFFLINE = import.meta.env.MODE === 'offline'

// A file:// page has no server paths, so the demo selects the workspaces with `?app`. It always turns on the recorded
// Copilot replay: the workspace is then the same whether it is reached from the landing or from the sidebar.
export const HOME = OFFLINE ? '?' : '/'
export const appHref = (route: Route, replay = false) => (OFFLINE ? `?app&copilot=fixture#${route}` : `/app${replay ? '?copilot=fixture' : ''}#${route}`)
export const inApp = () => (OFFLINE ? new URLSearchParams(window.location.search).has('app') : window.location.pathname.startsWith('/app'))
