/** Day and month boundaries for usage limits (UTC) and reports (an optional IANA time zone). Times are unix seconds. */

/** @returns the UTC midnight at or before `at`. */
export function utcDayStart(at: number): number {
  return Math.floor(at / 86_400) * 86_400
}

/** @returns the first second of the UTC month holding `at`. */
export function utcMonthStart(at: number): number {
  const date = new Date(at * 1000)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000
}

/** @returns `YYYY-MM-DD` of `at` in UTC. */
export function utcDayKey(at: number): string {
  return new Date(at * 1000).toISOString().slice(0, 10)
}

/** @returns whether `zone` is an IANA time zone this runtime knows. */
export function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/** @returns the local calendar parts of `at` in `zone`. */
function partsIn(at: number, zone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(at * 1000))
  const pick = (type: string): number => Number(parts.find(part => part.type === type)?.value ?? 0)
  return { year: pick('year'), month: pick('month'), day: pick('day') }
}

/** @returns `YYYY-MM-DD` of `at` in `zone`. */
export function dayKeyIn(at: number, zone: string): string {
  if (zone === 'UTC') return utcDayKey(at)
  const { year, month, day } = partsIn(at, zone)
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** @returns the wall-clock time of `at` in `zone`, read as if it were UTC. */
function wallClockUtc(at: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at * 1000))
  const pick = (type: string): number => Number(parts.find(part => part.type === type)?.value ?? 0)
  return Date.UTC(pick('year'), pick('month') - 1, pick('day'), pick('hour'), pick('minute'), pick('second')) / 1000
}

/** @returns the instant at which the calendar date (year, month, day) begins in `zone`. Months are 1-based; days may overflow. */
export function zonedMidnight(year: number, month: number, day: number, zone: string): number {
  const wanted = Date.UTC(year, month - 1, day) / 1000
  if (zone === 'UTC') return wanted
  // Correct the guess by the zone's offset there, twice for a daylight-saving change in between.
  let at = wanted
  for (let i = 0; i < 2; i += 1) at = wanted - (wallClockUtc(at, zone) - at)
  return at
}

/** @returns the first second of the calendar month holding `at` in `zone`. */
export function monthStartIn(at: number, zone: string): number {
  const { year, month } = partsIn(at, zone)
  return zonedMidnight(year, month, 1, zone)
}

/** @returns the first second of the month before the one holding `at` in `zone`. */
export function previousMonthStartIn(at: number, zone: string): number {
  const { year, month } = partsIn(monthStartIn(at, zone) - 1, zone)
  return zonedMidnight(year, month, 1, zone)
}
