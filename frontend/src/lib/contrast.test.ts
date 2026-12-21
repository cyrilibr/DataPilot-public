import { readFileSync } from 'node:fs'

// npm test runs from frontend/.
const css = readFileSync('src/index.css', 'utf8')

// WCAG 2.x contrast of the text tokens against the surfaces they are set on. Surfaces marked "measured" are the darkest
// pixels sampled in a browser under the text (sidebar frame under its translucent overlay, a hovered table row, the dawn sky).
const lin = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
const lum = ([r, g, b]: number[]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))
const ratio = (a: string | number[], b: string | number[]) => {
  const x = lum(typeof a === 'string' ? rgb(a) : a), y = lum(typeof b === 'string' ? rgb(b) : b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

/** Custom properties declared in the first rule whose selector contains `sel`. */
function tokens(sel: string) {
  const start = css.indexOf(sel + ' {') >= 0 ? css.indexOf(sel + ' {') : css.indexOf(sel + '{')
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start))
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2]]))
}
const light = tokens(":root, [data-theme='light']")
const dark = tokens("[data-theme='dark']")
const horizonLight = tokens('.horizon')
const horizonDark = tokens("[data-theme='dark'] .horizon")

const MIN = 4.5
const cases: [string, Record<string, string>, string[], number[][]][] = [
  ['light', light, ['ink', 'ink-2', 'ink-3', 'positive', 'caution', 'accent', 'danger'], [[222, 226, 229] /* measured frame */]],
  ['dark', dark, ['ink', 'ink-2', 'ink-3', 'positive', 'caution', 'accent'], [[35, 39, 46] /* measured hovered row */]],
]

describe.each(cases)('%s theme text tokens', (_, t, names, extra) => {
  const surfaces = [t.bg, t.panel, t['panel-2'], t.sunken, t.frame, t['accent-soft'], ...extra]
  it.each(names)('%s reaches 4.5:1 on the surfaces it is set on', (name) => {
    // Status colours are set on the content surfaces and their own soft tint, never on the sidebar frame.
    const content = [t.bg, t.panel, t['panel-2'], t.sunken]
    const on = name === 'positive' ? [...content, t['positive-soft']] : name === 'caution' ? [...content, t['caution-soft']] : surfaces
    const min = Math.min(...on.map((s) => ratio(t[name], s)))
    expect(min, `${name} ${t[name]}`).toBeGreaterThanOrEqual(MIN)
  })
})

describe('landing text tokens', () => {
  it('light: --l-ink3 and --l-ink2 on the darkest dawn-sky pixels behind hero text', () => {
    for (const bg of [[215, 215, 214], [214, 218, 222], [220, 214, 212], [225, 214, 208]]) for (const n of ['l-ink2', 'l-ink3']) expect(ratio(horizonLight[n], bg), `${n} on ${bg}`).toBeGreaterThanOrEqual(MIN)
  })
  it('dark: --l-ink2 and --l-ink3 on the night sky', () => {
    for (const bg of ['#0a0d12', '#0e141b', '#111a21']) for (const n of ['l-ink2', 'l-ink3']) expect(ratio(horizonDark[n], bg), `${n} on ${bg}`).toBeGreaterThanOrEqual(MIN)
  })
})
