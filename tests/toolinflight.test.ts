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
    // The long silent command.
    if (e.tool === 'Bash' && opts.commandMs) await clock.sleep(opts.commandMs)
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
  void $.tool.call({ tool: 'Bash', command: 'sleep', description: 'hang' })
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
  void $.tool.call({ tool: 'Bash', command: 'pnpm test', description: 'tests' })
  r.state.answer = { pending: true, marker: 'w4' }
  await r.clock.advance(30 * 60_000)
  expect(r.calls.every(c => c.toolInFlightSince === undefined)).toBe(true)
  expect(typeof r.calls.at(-1)!.turnStartedAt).toBe('string')
  expect(r.prompts).toHaveLength(0)
})

test("a subagent's own calls are not the main loop's", async ($, on) => {
  const r = await live($, on, { commandMs: 40 * 60_000 })
  await $.turn.start({ text: 'delegate', turnId: 'sub-1' })
  void $.tool.call({ tool: 'Bash', command: 'pnpm test', description: 'tests', agentId: 'agent-1' } as never)
  await r.clock.advance(POLL_MS)
  expect(r.calls.at(-1)!.toolInFlightSince).toBeUndefined()
})
