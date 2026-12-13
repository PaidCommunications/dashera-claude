import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'
import { POLL_MS, PUSH_MIN_GAP_MS, WAIT_SECONDS, refusedWait, takesWait, wakePrompt } from '../hooks/register'
import type { LiveCopyLease } from '../types'
import { trustDashera, withCheckIn } from './trust'

// 0.3.11 (8 Dec 2026, Julian: "Push not pull"): a Dashera whose wake_status
// takes waitSeconds holds an idle check open until something for the agent
// changes, and says push: true. The plugin asks again at once, so an idle
// session holds one open call instead of checking every POLL_MS.

const TOOL = 'mcp__dashera__wake_status'
const PUSH = 'Dashera wake. Each copy sends instance and turnStartedAt. Pass waitSeconds to hold a check, and knownMarker.'
const PLAIN = 'Dashera wake. Each copy sends instance.'
type Args = Record<string, unknown>

async function live($: Engine, on: On, opts: { description?: string; holds?: boolean; instant?: boolean; refusesWait?: boolean } = {}) {
  const clock = mock.clock(on)
  const lease = { value: undefined as LiveCopyLease | undefined, version: 0, writes: 0 }
  on('state.get', () => ({ value: { value: lease.value, version: lease.version } }))
  on('state.set', (_, e) => {
    const w = e as unknown as { value: LiveCopyLease }
    lease.value = JSON.parse(JSON.stringify(w.value))
    lease.version += 1
    lease.writes += 1
    return { value: { isSet: true as const, version: lease.version } }
  })
  const server = {
    answer: { pending: false, marker: null } as Record<string, unknown>,
    // Resolves the held call now, as a NOTIFY does.
    notify: null as null | (() => void),
  }
  const calls: Args[] = []
  const callAt: number[] = []
  const prompts: string[] = []
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess-push' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('tool.list', () => ({ value: withCheckIn([{ name: TOOL, description: opts.description ?? PUSH, mcp: true }]) }))
  trustDashera(on)
  // A held call ends when it is notified or its wait runs out; run() steps
  // the clock a second at a time and ends the calls whose wait ran out.
  const holds: { until: number; end: () => void }[] = []
  const run = async (ms: number) => {
    for (let t = 0; t < ms; t += 1_000) {
      await clock.advance(Math.min(1_000, ms - t))
      for (const h of holds.splice(0)) {
        if (clock.now() >= h.until) h.end()
        else holds.push(h)
      }
    }
  }
  on('tool.call', { tool: TOOL }, async (_, e) => {
    const args = { ...(e as unknown as Args) }
    calls.push(args)
    callAt.push(clock.now())
    if (opts.refusesWait && args.waitSeconds !== undefined) {
      const text = 'InputValidationError: An unexpected parameter `waitSeconds` was provided'
      return { result: [{ type: 'text', text }], text, isError: true }
    }
    let held = false
    const wait = typeof args.waitSeconds === 'number' ? args.waitSeconds : 0
    if (opts.holds !== false && wait > 0 && server.answer.pending !== true) {
      held = true
      await new Promise<void>(resolve => {
        const h = { until: clock.now() + wait * 1000, end: resolve }
        holds.push(h)
        server.notify = () => {
          holds.splice(holds.indexOf(h), 1)
          resolve()
        }
      })
      server.notify = null
    }
    if (opts.instant) held = true
    const text = JSON.stringify({ ...server.answer, ...(held ? { push: true } : {}), session: { code: 'S-9A5B0C', name: null } })
    return { result: [{ type: 'text', text }], text }
  })
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('ui.status', () => ({ value: undefined }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  return { clock, run, lease, server, calls, callAt, prompts }
}

test('every Dashera is asked to hold, whatever its cached description says (0.3.14)', () => {
  expect(takesWait({ description: PUSH })).toBe(true)
  expect(takesWait({ description: PLAIN })).toBe(true)
  // The Mac Studio's cached description named no fields at all (8 Dec 2026).
  expect(takesWait({ description: 'Yes or no: is anything new addressed to you in Dashera?' })).toBe(true)
  expect(takesWait({ description: PUSH }, true)).toBe(false)
  expect(WAIT_SECONDS).toBeLessThan(100)
})

test('refusedWait reads a refusal of waitSeconds or knownMarker, nothing else', () => {
  expect(refusedWait({ failed: true, text: 'InputValidationError: An unexpected parameter `waitSeconds` was provided' })).toBe(true)
  expect(refusedWait({ failed: true, text: 'unknown_argument: knownMarker' })).toBe(true)
  expect(refusedWait({ failed: true, text: 'timed out' })).toBe(false)
  expect(refusedWait({ failed: false, text: 'unexpected waitSeconds' })).toBe(false)
})

test('an idle session holds one check at a time: about one call per held wait, not one per POLL_MS', async ($, on) => {
  const r = await live($, on)
  await r.run(6_000)
  expect(r.calls).toHaveLength(1)
  expect(r.calls[0]!.waitSeconds).toBe(WAIT_SECONDS)
  // Ten minutes idle: each held call runs its full wait, the next right after.
  await r.run(10 * 60_000)
  const perHold = Math.round((10 * 60_000) / (WAIT_SECONDS * 1000 + 1_000))
  expect(r.calls.length).toBeLessThanOrEqual(perHold + 2)
  expect(r.calls.length).toBeLessThan((10 * 60_000) / POLL_MS)
  expect(r.calls.every(c => c.waitSeconds === WAIT_SECONDS)).toBe(true)
  // Back to back: never a POLL_MS gap between a held call's end and the next.
  for (let i = 1; i < r.callAt.length; i++) {
    expect(r.callAt[i]! - r.callAt[i - 1]!).toBeLessThanOrEqual(WAIT_SECONDS * 1000 + 2_000)
  }
})

test('a new item answers the held call at once and wakes within the burst wait', async ($, on) => {
  const r = await live($, on)
  await r.run(6_000 + 10_000)
  expect(r.server.notify).not.toBeNull()
  r.server.answer = { pending: true, marker: 'p1' }
  r.server.notify!()
  // The burst's 20-second wait, then the wake-up: far under a POLL_MS cycle plus the wait.
  await r.run(21_000)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
})

test('the lease is renewed while a check is held, with no extra call', async ($, on) => {
  const r = await live($, on)
  await r.run(6_000)
  const calls = r.calls.length
  const writes = r.lease.writes
  await r.run(POLL_MS + 1_000)
  // Still inside the first held wait: no new call, but the lease was renewed.
  expect(r.calls.length).toBe(calls)
  expect(r.lease.writes).toBeGreaterThan(writes)
  expect(r.clock.now() - r.lease.value!.renewedAt).toBeLessThanOrEqual(POLL_MS)
})

test('a Dashera that does not hold (no push in the answer) is checked every POLL_MS', async ($, on) => {
  const r = await live($, on, { holds: false })
  await r.run(6_000 + 10 * POLL_MS)
  expect(r.calls.length).toBeGreaterThanOrEqual(10)
  expect(r.calls.length).toBeLessThanOrEqual(12)
})

test('a connection that refuses waitSeconds stops sending it and is checked every POLL_MS', async ($, on) => {
  const r = await live($, on, { refusesWait: true })
  await r.run(6_000 + 4 * POLL_MS)
  // The first check is refused and asked again plainly; then plain checks.
  expect(r.calls[0]!.waitSeconds).toBe(WAIT_SECONDS)
  expect(r.calls[1]!.waitSeconds).toBeUndefined()
  expect(r.calls.slice(1).every(c => c.waitSeconds === undefined && c.knownMarker === undefined)).toBe(true)
  expect(r.calls.length).toBeGreaterThanOrEqual(5)
  expect(r.calls.length).toBeLessThanOrEqual(7)
})

test('a Dashera that says push but answers at once is asked at most 12 times a minute', async ($, on) => {
  const r = await live($, on, { holds: false, instant: true })
  await r.run(6_000 + 60_000)
  expect(r.calls.length).toBeGreaterThan(2)
  expect(r.calls.length).toBeLessThanOrEqual(60_000 / PUSH_MIN_GAP_MS + 2)
})

test('0.3.12: a running turn holds its checks too, and the turn report rides on each one', async ($, on) => {
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  const r = await live($, on)
  await r.run(6_000)
  await $.turn.start({ text: 'work', turnId: 't1' })
  const from = r.calls.length
  await r.run(5 * 60_000)
  const during = r.calls.slice(from)
  // Held back to back: about one per WAIT_SECONDS, never one per POLL_MS.
  expect(during.length).toBeLessThanOrEqual(Math.ceil((5 * 60_000) / (WAIT_SECONDS * 1000)) + 1)
  expect(during.every(c => c.waitSeconds === WAIT_SECONDS)).toBe(true)
  expect(during.some(c => typeof c.turnStartedAt === 'string')).toBe(true)
})

test('0.3.12: while its item is still pending, the check is held with knownMarker', async ($, on) => {
  const r = await live($, on)
  r.server.answer = { pending: true, marker: 'k1' }
  await r.run(6_000 + 30_000)
  const withKnown = r.calls.filter(c => c.knownMarker === 'k1')
  expect(withKnown.length).toBeGreaterThan(0)
})
