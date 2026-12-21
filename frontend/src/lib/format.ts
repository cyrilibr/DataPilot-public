import type { Decimal } from '../api/types'

export const UNAVAILABLE = 'Unavailable'

const brl = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'BRL' })
const brlCompact = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'BRL', notation: 'compact', maximumFractionDigits: 1 })
const brlWhole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0, minimumFractionDigits: 0 })
const int = new Intl.NumberFormat('en-US')

// Decimal strings go straight to Intl (exact, no float round-trip).
export const formatBRL = (v: Decimal | null) => (v === null ? UNAVAILABLE : brl.format(v as unknown as number))
/** Prominent totals only; the exact amount stays available through formatBRL. */
export const formatBRLWhole = (v: Decimal | null) => (v === null ? UNAVAILABLE : brlWhole.format(v as unknown as number))
export const formatBRLCompact = (v: number) => brlCompact.format(v)
export const formatInt = (n: number) => int.format(n)
export const formatPct = (v: Decimal | null) => (v === null ? UNAVAILABLE : `${v}%`)
export const formatHours = (v: Decimal | null) => (v === null ? UNAVAILABLE : `${v} h`)
/** Readable duration for a mean in hours: "7 d 22 h" from 24 h up, one decimal of an hour below. Use formatHours for the exact figure. */
export function formatDuration(v: Decimal | null): string {
  if (v === null) return UNAVAILABLE
  const h = Number(v)
  if (!Number.isFinite(h) || h < 0) return formatHours(v)
  if (Math.round(h * 10) < 240) return `${h.toFixed(1)} h` // 23.96 would print as "24.0 h", so it falls through to days
  let d = Math.floor(h / 24), r = Math.round(h - d * 24)
  if (r === 24) { d += 1; r = 0 }
  return r === 0 ? `${d} d` : `${d} d ${r} h`
}
export const formatScore = (v: Decimal | null) => (v === null ? UNAVAILABLE : `${v} / 5`)

/** The live dataset labels categories with snake_case slugs; show them as readable text. Other labels pass through. */
export const formatCategory = (label: string) => (/^[a-z0-9_]+$/.test(label) ? label.replace(/_+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase()) : label)
