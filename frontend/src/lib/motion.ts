/** True only when the page is opened with `?still`, for screenshots: every animation shows its final state. Never inferred from the browser, so crawlers and audits see the page users see. */
export const capture = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('still')
/** Read at render time, so Recharts animations follow the preference even when it changes while the page is open. */
export const prefersReducedMotion = () => capture || (typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
/** The house curve: a long, soft ease-out. */
export const EASE = [0.22, 1, 0.36, 1] as const
