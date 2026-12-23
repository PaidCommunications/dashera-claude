import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'
import {
  POLL_MS,
  STUCK_NOTE,
  STUCK_TURN_MS,
  TOOL_IN_FLIGHT_MAX_MS,
  TURN_IDLE_MS,
  toolIsLive,
  toolsInFlightAt,
  turnIsLive,
  turnStartedAtToSend,
  wakePrompt,
} from '../hooks/register'
import { trustDashera, withCheckIn } from './trust'

// 0.3.18 (task 90e05f43, 23 Dec 2026): a turn running one long silent
// command (a 38-minute test run) made no tool call for 5 minutes, so the
// plugin took it for stuck: it sent "none" and let a wake-up through, and
// Dashera woke a session that was working. Now the main loop's call still
// running keeps its turn running, for 2 hours at most, and the checks
// already running say since when (toolInFlightSince), a time and nothing
// else, only to a Dashera that takes it.

const TOOL = 'mcp__dashera__wake_status'
const DESCRIPTION =
  'Dashera wake. Each copy sends instance. The plugin reports turnStartedAt, deliveredMarker, activity, activityAt, toolInFlightSince and toolExpiredSince.'
// A Dashera from before review 84262015: the flag, but not the expiry.
const FLAG_ONLY_DESCRIPTION =
  'Dashera wake. Each copy sends instance. The plugin reports turnStartedAt, deliveredMarker, activity, activityAt and toolInFlightSince.'
const OLD_DESCRIPTION = 'Dashera wake. Each copy sends instance. The plugin reports turnStartedAt and deliveredMarker.'
type Args = Record<string, unknown>

async function live($: Engine, on: On, opts: { description?: string; commandMs?: number } = {}) {
  const clock = mock.clock(on)
  const state = { answer: { pending: false, marker: null } as Record<string, unknown> }
  const calls: Args[] = []
  const prompts: string[] = []
  const statuses: string[] = []
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess-inflight' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('tool.list', () => ({ value: withCheckIn([{ name: TOOL, description: opts.description ?? DESCRIPTION, mcp: true }]) }))
  trustDashera(on)
  on('tool.call', async (_, e) => {
    if (e.tool === TOOL) {
      calls.push({ ...(e as unknown as Args) })
      const text = JSON.stringify({ ...state.answer, session: { code: 'S-5A1E01', name: null }, pollSeconds: 15 })
      return { result: [{ type: 'text', text }], text }
    }
    // The long silent command: its own `ms`, else the test's commandMs.
    const ms = (e as unknown as { ms?: number }).ms ?? opts.commandMs
    if (e.tool === 'Bash' && ms) await clock.sleep(ms)
    return { result: [{ type: 'text', text: 'ok' }], text: 'ok' }
  })
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('ui.status', (_, e) => {
    statuses.push(String(e.text))
    return { value: undefined }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000)
  return { clock, state, calls, prompts, statuses }
}

const done = (turnId: string) => ({ answer: 'done', durationMs: 1000, isAborted: false, turnId, reason: 'answer' as const })

test('toolIsLive and turnIsLive: a call in flight keeps an open turn running, for 2 hours at most', () => {
  expect(toolIsLive(null, 1000)).toBe(false)
  expect(toolIsLive(0, TOOL_IN_FLIGHT_MAX_MS - 1)).toBe(true)
  expect(toolIsLive(0, TOOL_IN_FLIGHT_MAX_MS)).toBe(false)
  // 40 quiet minutes with a call in flight: running.
  expect(turnIsLive(true, 0, 0, 40 * 60_000, 0)).toBe(true)
  // The same without one: over (no sign of life for 5 minutes).
  expect(turnIsLive(true, 0, 0, 40 * 60_000)).toBe(false)
  // A closed turn is never running, whatever is in flight.
  expect(turnIsLive(false, 0, 0, 1000, 0)).toBe(false)
  // Over 2 hours in flight: stale, judged as before.
  expect(turnIsLive(true, 0, 0, TOOL_IN_FLIGHT_MAX_MS + 1, 0)).toBe(false)
  // The turn's start keeps going out past 30 minutes while a call runs.
  expect(turnStartedAtToSend(true, 0, STUCK_TURN_MS + 1, null, 0)).toBe(new Date(0).toISOString())
  expect(turnStartedAtToSend(true, 0, STUCK_TURN_MS + 1, new Date(0).toISOString())).toBe('none')
})

test('a 40-minute silent command holds the wake-up and every check says since when', async ($, on) => {
  const r = await live($, on, { commandMs: 40 * 60_000 })
  const turnAt = r.clock.now()
  await $.turn.start({ text: 'run the tests', turnId: 'long-1' })
  const commandAt = r.clock.now()
  const running = $.tool.call({ tool: 'Bash', command: 'pnpm test', description: 'tests' })
  r.state.answer = { pending: true, marker: 'w1' }
  await r.clock.advance(39 * 60_000)
  expect(r.prompts).toHaveLength(0)
  expect(r.statuses.some(s => s.includes(STUCK_NOTE))).toBe(false)
  const last = r.calls.at(-1)!
  expect(last.turnStartedAt).toBe(new Date(turnAt).toISOString())
  expect(last.toolInFlightSince).toBe(new Date(commandAt).toISOString())
  expect(r.calls.some(c => c.turnStartedAt === 'none')).toBe(false)
  // Only the time: nothing of the command.
  for (const c of r.calls) expect(JSON.stringify(c)).not.toContain('pnpm')
  // The command answers and the turn ends: the wake-up goes.
  await r.clock.advance(2 * 60_000)
  await running
  await $.turn.complete(done('long-1'))
  await r.clock.advance(20_000)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
})

test('once the command answers, the flag stops; the quiet turn after it is judged as before', async ($, on) => {
  const r = await live($, on, { commandMs: 10 * 60_000 })
  await $.turn.start({ text: 'run the tests', turnId: 'long-2' })
  const running = $.tool.call({ tool: 'Bash', command: 'pnpm test', description: 'tests' })
  await r.clock.advance(10 * 60_000 + 1_000)
  await running
  await r.clock.advance(POLL_MS)
  expect(r.calls.at(-1)!.toolInFlightSince).toBeUndefined()
  // No call in flight and quiet past 5 minutes: over, and a wake-up goes.
  r.state.answer = { pending: true, marker: 'w2' }
  await r.clock.advance(TURN_IDLE_MS + 60_000)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
})

test('a call in flight over 2 hours is taken as stuck: the wake-up goes', { timeoutMs: 30_000 }, async ($, on) => {
  const r = await live($, on, { commandMs: 5 * 60 * 60_000 })
  await $.turn.start({ text: 'hung', turnId: 'hung-1' })
  void $.tool.call({ tool: 'Bash', command: 'sleep', description: 'hang' }).catch(() => {})
  r.state.answer = { pending: true, marker: 'w3' }
  await r.clock.advance(TOOL_IN_FLIGHT_MAX_MS - 60_000)
  expect(r.prompts).toHaveLength(0)
  await r.clock.advance(2 * 60_000)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
  expect(r.statuses.some(s => s.includes(STUCK_NOTE))).toBe(true)
})

test('an older Dashera that does not take it gets no flag, and the turn still holds the wake-up', async ($, on) => {
  const r = await live($, on, { description: OLD_DESCRIPTION, commandMs: 40 * 60_000 })
  await $.turn.start({ text: 'run the tests', turnId: 'old-1' })
  void $.tool.call({ tool: 'Bash', command: 'pnpm test', description: 'tests' }).catch(() => {})
  r.state.answer = { pending: true, marker: 'w4' }
  await r.clock.advance(30 * 60_000)
  expect(r.calls.every(c => c.toolInFlightSince === undefined)).toBe(true)
  expect(typeof r.calls.at(-1)!.turnStartedAt).toBe('string')
  expect(r.prompts).toHaveLength(0)
})

test("a subagent's own calls are not the main loop's", async ($, on) => {
  const r = await live($, on, { commandMs: 40 * 60_000 })
  await $.turn.start({ text: 'delegate', turnId: 'sub-1' })
  void $.tool.call({ tool: 'Bash', command: 'pnpm test', description: 'tests', agentId: 'agent-1' } as never).catch(() => {})
  await r.clock.advance(POLL_MS)
  expect(r.calls.at(-1)!.toolInFlightSince).toBeUndefined()
})

// Review 84262015.

test('toolsInFlightAt: the oldest call under the 2 hours counts; one past them is only said', () => {
  const MIN = 60_000
  const now = 200 * MIN
  // Nothing in flight.
  expect(toolsInFlightAt([], 0, now)).toEqual({ live: null, expired: null })
  // One at 125 minutes and one at 40: the newer keeps the turn, the older is said.
  expect(toolsInFlightAt([now - 125 * MIN, now - 40 * MIN], 0, now)).toEqual({ live: now - 40 * MIN, expired: now - 125 * MIN })
  // Two under the 2 hours: the older.
  expect(toolsInFlightAt([now - 40 * MIN, now - 50 * MIN], 0, now).live).toBe(now - 50 * MIN)
  // Exactly 2 hours is past them.
  expect(toolsInFlightAt([now - TOOL_IN_FLIGHT_MAX_MS], 0, now)).toEqual({ live: null, expired: now - TOOL_IN_FLIGHT_MAX_MS })
  // A call from before this turn keeps nothing running.
  expect(toolsInFlightAt([now - 40 * MIN], now - 10 * MIN, now).live).toBeNull()
})

test('two calls across the 2 hours: the newer one keeps the turn and the wake-up waits', { timeoutMs: 30_000 }, async ($, on) => {
  const MIN = 60_000
  const r = await live($, on)
  const turnAt = r.clock.now()
  await $.turn.start({ text: 'two commands', turnId: 'two-1' })
  const hungAt = r.clock.now()
  void $.tool.call({ tool: 'Bash', command: 'sleep', description: 'hang', ms: 6 * 60 * MIN } as never).catch(() => {}).catch(() => {})
  await r.clock.advance(85 * MIN)
  const newerAt = r.clock.now()
  const newer = $.tool.call({ tool: 'Bash', command: 'pnpm test', description: 'tests', ms: 60 * MIN } as never)
  r.state.answer = { pending: true, marker: 'w5' }
  // The first call is at 125 minutes, the second at 40: still running.
  await r.clock.advance(40 * MIN)
  expect(r.prompts).toHaveLength(0)
  expect(r.statuses.some(s => s.includes(STUCK_NOTE))).toBe(false)
  const last = r.calls.at(-1)!
  expect(last.turnStartedAt).toBe(new Date(turnAt).toISOString())
  expect(last.toolInFlightSince).toBe(new Date(newerAt).toISOString())
  expect(last.toolExpiredSince).toBe(new Date(hungAt).toISOString())
  expect(r.calls.some(c => c.turnStartedAt === 'none')).toBe(false)
  // The newer call answers; nothing under the 2 hours is left, so after the
  // quiet 5 minutes the turn is taken as stuck and the wake-up goes.
  await r.clock.advance(20 * MIN + 1_000)
  await newer
  await r.clock.advance(TURN_IDLE_MS + MIN)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
  expect(r.statuses.some(s => s.includes(STUCK_NOTE))).toBe(true)
})

test('past the 2 hours every check says the call ran out, until it answers', { timeoutMs: 30_000 }, async ($, on) => {
  const MIN = 60_000
  const r = await live($, on)
  const turnAt = r.clock.now()
  await $.turn.start({ text: 'slow', turnId: 'slow-1' })
  const commandAt = r.clock.now()
  const command = new Date(commandAt).toISOString()
  const running = $.tool.call({ tool: 'Bash', command: 'make all', description: 'slow', ms: 130 * MIN } as never)
  // Under the 2 hours: the turn's start and the call, no expiry.
  await r.clock.advance(119 * MIN)
  const before = r.calls.length
  expect(r.calls.at(-1)!.turnStartedAt).toBe(new Date(turnAt).toISOString())
  expect(r.calls.at(-1)!.toolInFlightSince).toBe(command)
  expect(r.calls.every(c => c.toolExpiredSince === undefined)).toBe(true)
  // 120 to 126 minutes: "none" once, and the expiry on every check, the
  // one with "none" and the ones after it that carry no turn at all.
  await r.clock.advance(7 * MIN)
  const after = r.calls.slice(before).filter(c => c.toolExpiredSince !== undefined)
  expect(after.length).toBeGreaterThan(2)
  expect(after.every(c => c.toolExpiredSince === command && c.toolInFlightSince === undefined)).toBe(true)
  expect(after.filter(c => c.turnStartedAt === 'none')).toHaveLength(1)
  expect(after[0].turnStartedAt).toBe('none')
  expect(after.at(-1)!.turnStartedAt).toBeUndefined()
  expect(r.calls.at(-1)!.toolExpiredSince).toBe(command)
  // Only times: nothing of the command.
  for (const c of r.calls) expect(JSON.stringify(c)).not.toContain('make')
  // The command answers at 130 minutes and the turn ends as usual: the
  // checks after say neither.
  await r.clock.advance(4 * MIN + 1_000)
  await running
  await $.turn.complete(done('slow-1'))
  const ended = r.calls.length
  await r.clock.advance(2 * MIN)
  const later = r.calls.slice(ended)
  expect(later.length).toBeGreaterThan(0)
  expect(later.every(c => c.toolExpiredSince === undefined && c.toolInFlightSince === undefined)).toBe(true)
})

test('the expiry outlives a wake-up that went past the stuck turn', { timeoutMs: 30_000 }, async ($, on) => {
  const MIN = 60_000
  const r = await live($, on)
  await $.turn.start({ text: 'hung', turnId: 'hung-2' })
  const commandAt = r.clock.now()
  void $.tool.call({ tool: 'Bash', command: 'sleep', description: 'hang', ms: 6 * 60 * MIN } as never).catch(() => {}).catch(() => {})
  r.state.answer = { pending: true, marker: 'w6' }
  await r.clock.advance(TOOL_IN_FLIGHT_MAX_MS + 2 * MIN)
  // The wake-up went, and the stuck turn was forgotten.
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
  r.state.answer = { pending: false, marker: null }
  const sent = r.calls.length
  await r.clock.advance(2 * MIN)
  const later = r.calls.slice(sent)
  expect(later.length).toBeGreaterThan(0)
  expect(later.every(c => c.toolExpiredSince === new Date(commandAt).toISOString())).toBe(true)
})

test('a Dashera that takes the flag but not the expiry gets no expiry', { timeoutMs: 30_000 }, async ($, on) => {
  const MIN = 60_000
  const r = await live($, on, { description: FLAG_ONLY_DESCRIPTION })
  await $.turn.start({ text: 'hung', turnId: 'hung-3' })
  void $.tool.call({ tool: 'Bash', command: 'sleep', description: 'hang', ms: 6 * 60 * MIN } as never).catch(() => {}).catch(() => {})
  await r.clock.advance(TOOL_IN_FLIGHT_MAX_MS + 5 * MIN)
  expect(r.calls.some(c => c.toolInFlightSince !== undefined)).toBe(true)
  expect(r.calls.every(c => c.toolExpiredSince === undefined)).toBe(true)
})
