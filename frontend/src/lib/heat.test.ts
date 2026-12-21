import { readFileSync } from 'node:fs'
import { heatStyle } from './labChart'

const HEAT_STEPS = 6 // steps 0 to 5, see heatSteps()

// npm test runs from frontend/.
const css = readFileSync('src/index.css', 'utf8')

// sRGB <-> OKLab, because the heatmap fills are CSS `color-mix(in oklab, ...)` of the accent into the panel.
const lin = (v: number) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
const gam = (v: number) => { v = Math.min(1, Math.max(0, v)); return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055) }
const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))
const toLab = ([r, g, b]: number[]) => {
  r = lin(r); g = lin(g); b = lin(b)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]
}
const fromLab = ([L, a, b]: number[]) => {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(gam)
}
const mix = (a: string, b: string, pct: number) => { const A = toLab(rgb(a)), B = toLab(rgb(b)); return fromLab(A.map((x, i) => (x * pct) / 100 + B[i] * (1 - pct / 100))) }
const lum = (c: number[]) => { const [r, g, b] = c.map((x) => lin(Math.round(x))); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
const ratio = (x: number[], y: number[]) => { const a = lum(x), b = lum(y); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) }

/** The declaration block of the first rule whose selector line starts with `sel`. */
const block = (sel: string) => { const i = css.indexOf(sel + ' {'); return css.slice(css.indexOf('{', i) + 1, css.indexOf('\n}', i)) }
const THEMES = { light: block(":root, [data-theme='light']"), dark: block("[data-theme='dark']") }
const token = (body: string, name: string) => body.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim() ?? ''
const hex = (body: string, name: string) => token(body, name)

/** Resolves a `heatStyle` fill to its actual sRGB pixel and its text colour in one theme. */
function resolve(body: string, step: number) {
  const { background, color } = heatStyle(step)
  const m = background.match(/^color-mix\(in oklab, var\(--accent\) var\(--(heat-\d)\), var\(--panel\)\)$/)
  expect(m, background).not.toBeNull()
  const pct = parseFloat(token(body, m![1]))
  const text = color.match(/^var\(--([\w-]+)\)$/)
  expect(text, color).not.toBeNull()
  return { pct, bg: mix(hex(body, 'accent'), hex(body, 'panel'), pct), fg: rgb(hex(body, text![1])) }
}

describe.each(Object.entries(THEMES))('%s heatmap', (_t, body) => {
  it.each(Array.from({ length: HEAT_STEPS }, (_, s) => s))('step %i: the 13px value reaches 4.5:1 on its own fill', (s) => {
    const { bg, fg } = resolve(body, s)
    expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5)
  })

  it('keeps the intensity ordering: each step mixes in strictly more accent', () => {
    const pcts = Array.from({ length: HEAT_STEPS }, (_, s) => resolve(body, s).pct)
    pcts.slice(1).forEach((p, i) => expect(p).toBeGreaterThan(pcts[i]))
  })

  it('selected and focused cells keep the fill, and their rings and outline stand apart from the panel', () => {
    // States only add a box-shadow ring (--panel gap, then --ink) or the global focus outline (--accent); the fill and text never change.
    const panel = rgb(hex(body, 'panel'))
    expect(ratio(rgb(hex(body, 'ink')), panel)).toBeGreaterThanOrEqual(3)
    expect(ratio(rgb(hex(body, 'accent')), panel)).toBeGreaterThanOrEqual(3)
  })
})
