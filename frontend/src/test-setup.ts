import '@testing-library/jest-dom/vitest'

// jsdom lacks these; Recharts and the theme hook need them.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia
// jsdom has <dialog> without the modal API; open/close are enough for the command menu tests.
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true }
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false }


// The Overview and Lab load their chart modules lazily. Evaluating Recharts for the first time is synchronous and CPU-bound, and
// under contention it consumed the first test's whole find* wait. Importing the chunks here moves that cost before any test
// starts, so the default 1 s wait holds (measured: 0 failures in 3 loaded runs, against 1 to 6 per run without it, and still 5
// to 6 with only a longer wait).
await Promise.all([import('./components/Charts'), import('./components/LabCharts')])
