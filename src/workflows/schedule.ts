/** When a trigger node's schedule is next due (spec §7.8). Times are epoch seconds. */

import type { Workflow, WorkflowGraph, WorkflowSchedule } from './types.ts'

const DAY = 86_400

/** Seconds the zone's clock is ahead of UTC at `time`. */
function offsetAt(time: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(time * 1000)
  const part = (type: string) => Number(parts.find(item => item.type === type)!.value)
  return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) / 1000 - time
}

/** @returns the first time after `after` the schedule is due; an `at` schedule is due at its own time. */
export function nextDue(schedule: WorkflowSchedule, after: number): number {
  if (schedule.kind === 'every') return after + schedule.minutes * 60
  if (schedule.kind === 'at') return schedule.at
  const zone = schedule.tz ?? 'UTC'
  // The zone's calendar day of `after`, written as if it were UTC.
  const local = after + offsetAt(after, zone)
  const today = local - (((local % DAY) + DAY) % DAY) + schedule.hour * 3600 + schedule.minute * 60
  for (let day = 0; ; day++) {
    const wall = today + day * DAY
    // Twice: the offset at the answer may differ from the first guess's (a clock change).
    const time = wall - offsetAt(wall - offsetAt(wall, zone), zone)
    if (time > after) return time
  }
}

/**
 * The newest time due by `now`, counting from `after`, so a server that was down fires once.
 * @returns `undefined` when nothing is due yet.
 */
export function latestDue(schedule: WorkflowSchedule, after: number, now: number): number | undefined {
  let due = nextDue(schedule, after)
  if (due > now) return undefined
  if (schedule.kind === 'every') return due + Math.floor((now - due) / (schedule.minutes * 60)) * schedule.minutes * 60
  if (schedule.kind === 'daily') for (let next = nextDue(schedule, due); next <= now; next = nextDue(schedule, due)) due = next
  return due
}

/**
 * When each scheduled trigger started counting. A trigger keeps its time until its schedule
 * changes or the workflow was paused, so editing the rest of the graph does not push it back.
 */
export function armSchedules(previous: Pick<Workflow, 'graph' | 'armed' | 'paused'> | undefined, graph: WorkflowGraph, now: number): NonNullable<Workflow['armed']> {
  const armed: NonNullable<Workflow['armed']> = {}
  for (const node of graph.nodes) {
    if (node.kind !== 'trigger' || node.schedule === undefined) continue
    const spec = JSON.stringify(node.schedule)
    const old = previous?.paused ? undefined : previous?.armed?.[node.id]
    armed[node.id] = old?.spec === spec ? old : { at: now, spec }
  }
  return armed
}
