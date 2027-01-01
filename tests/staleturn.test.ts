import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'
import {
  POLL_MS,
  QUEUED_HOLD_MS,
  QUEUE_LOST_MS,
  STUCK_NOTE,
  STUCK_TURN_MS,
  stillQueued,
  TURN_IDLE_MS,
  turnIsLive,
  wakePrompt, LOST_TRIES, NOT_ENTERING_STATUS, ENDED_STATUS } from '../hooks/register'
import { trustDashera, withCheckIn, runsTurn } from './trust'

// 0.3.8 (Wake test 3, 16 Nov 2026): after a clean app restart a task
// notification was dequeued as a turn at 16:33:30Z, but the model ran only
// when the person typed at 16:36:32Z. A turn.start with no turn.complete kept
// the session "busy" and held a wake-up for STUCK_TURN_MS (30 min). Now a
// turn with no sign of life (its start or a tool call) for TURN_IDLE_MS
// holds nothing, and a new turn after such a gap clears it.

const TOOL = 'mcp__dashera__wake_status'
const DESCRIPTION = 'Dashera wake. Each copy sends instance. The plugin reports turnStartedAt and deliveredMarker.'
type Args = Record<string, unknown>

async function live($: Engine, on: On, opts: { queue?: () => boolean; held?: () => boolean; slow?: boolean; drop?: () => boolean; description?: string } = {}) {
  const clock = mock.clock(on)
  const state = { answer: { pending: false, marker: null } as Record<string, unknown> }
  const calls: Args[] = []
  const prompts: string[] = []
  const statuses: string[] = []
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess-stale' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('tool.list', () => ({ value: withCheckIn([{ name: TOOL, description: opts.description ?? DESCRIPTION, mcp: true }]) }))
  trustDashera(on)
  on('tool.call', (_, e) => {
    if (e.tool === TOOL) {
      calls.push({ ...(e as unknown as Args) })
      const text = JSON.stringify({ ...state.answer, session: { code: 'S-5A1E00', name: null }, pollSeconds: 15 })
      return { result: [{ type: 'text', text }], text }
    }
    return { result: [{ type: 'text', text: 'ok' }], text: 'ok' }
  })
  on('prompt.submit', async (_, e) => {
    prompts.push(e.text)
    if (opts.drop?.()) return { drop: 'the engine refused it' }
    // Queued behind a running turn: no answer for longer than the plugin waits.
    if (opts.queue?.()) await clock.sleep(40_000)
    // Held: accepted at once, and no turn of its own yet.
    else if (!opts.held?.()) await runsTurn($, e.text)
    // Its turn began, and the submit answers after the plugin stopped waiting.
    if (opts.slow) await clock.sleep(40_000)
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

test('turnIsLive: open and a sign of life under 5 min ago, however old it is', () => {
  expect(turnIsLive(false, 0, 1000)).toBe(false)
  expect(turnIsLive(true, 0, TURN_IDLE_MS - 1)).toBe(true)
  expect(turnIsLive(true, 0, TURN_IDLE_MS)).toBe(false)
  // Hours after it began (0.3.22).
  expect(turnIsLive(true, 10 * STUCK_TURN_MS, 10 * STUCK_TURN_MS + 500)).toBe(true)
})

test('stillQueued: for 2 hours at most, and for a minute once the session is idle', () => {
  expect(stillQueued(0, null, QUEUED_HOLD_MS - 1)).toBe(true)
  expect(stillQueued(0, null, QUEUED_HOLD_MS)).toBe(false)
  expect(stillQueued(0, 1000, 1000 + QUEUE_LOST_MS - 1)).toBe(true)
  expect(stillQueued(0, 1000, 1000 + QUEUE_LOST_MS)).toBe(false)
  // After one loss in a row, 5 minutes; after two, 25.
  expect(stillQueued(0, 1000, 1000 + 5 * QUEUE_LOST_MS - 1, 1)).toBe(true)
  expect(stillQueued(0, 1000, 1000 + 5 * QUEUE_LOST_MS, 1)).toBe(false)
  expect(stillQueued(0, 1000, 1000 + 25 * QUEUE_LOST_MS - 1, 2)).toBe(true)
  expect(stillQueued(0, 1000, 1000 + 25 * QUEUE_LOST_MS, 2)).toBe(false)
})

test('a turn that started and never ran: the wake-up goes after 5 idle minutes, not 30', async ($, on) => {
  const r = await live($, on)
  await $.turn.start({ text: 'task notification', turnId: 'dequeued-1' })
  r.state.answer = { pending: true, marker: 'w1' }
  await r.clock.advance(TURN_IDLE_MS - 30_000)
  expect(r.prompts).toHaveLength(0)
  await r.clock.advance(60_000)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
  expect(r.statuses.some(s => s.includes(STUCK_NOTE))).toBe(true)
  expect(r.statuses.some(s => s.includes('a turn looked stuck; wake-up'))).toBe(true)
})

test('a new turn after the idle gap clears the stale one', async ($, on) => {
  const r = await live($, on)
  await $.turn.start({ text: 'task notification', turnId: 'stale-1' })
  await r.clock.advance(TURN_IDLE_MS + 10_000)
  // The person types: a new turn, which then ends.
  await $.turn.start({ text: 'hello', turnId: 'typed-1' })
  await r.clock.advance(20_000)
  await $.turn.complete(done('typed-1'))
  // The session is idle now: a wake-up goes at once.
  r.state.answer = { pending: true, marker: 'w2' }
  await r.clock.advance(45_000)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
})

test('a turn with recent tool calls still holds the wake-up', async ($, on) => {
  const r = await live($, on)
  await $.turn.start({ text: 'build', turnId: 'busy-1' })
  r.state.answer = { pending: true, marker: 'w3' }
  for (let i = 0; i < 6; i++) {
    await $.tool.call({ tool: 'Read', file_path: '/w/a.ts' })
    await r.clock.advance(2 * 60_000)
  }
  expect(r.prompts).toHaveLength(0)
  await $.turn.complete(done('busy-1'))
  await r.clock.advance(20_000)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
})

test('turnStartedAt is not reported for a stale turn', async ($, on) => {
  const r = await live($, on)
  await $.turn.start({ text: 'task notification', turnId: 'stale-2' })
  await r.clock.advance(60_000)
  expect(typeof r.calls.at(-1)!.turnStartedAt).toBe('string')
  expect(r.calls.at(-1)!.turnStartedAt).not.toBe('none')
  await r.clock.advance(TURN_IDLE_MS + 3 * POLL_MS)
  // Said once as over, then nothing.
  expect(r.calls.some(c => c.turnStartedAt === 'none')).toBe(true)
  const last = r.calls.slice(-3)
  expect(last.every(c => c.turnStartedAt === undefined)).toBe(true)
})

test('a wake-up queued behind a long command is marked delivered when its turn starts', async ($, on) => {
  let queue = true
  const r = await live($, on, { queue: () => queue })
  await $.turn.start({ text: 'long build', turnId: 'long-1' })
  await $.tool.call({ tool: 'Bash', command: 'make', description: 'build' })
  r.state.answer = { pending: true, marker: 'w4' }
  // One command runs past 5 minutes: the wake-up goes and the engine queues it.
  await r.clock.advance(TURN_IDLE_MS + 60_000)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
  r.state.answer = { pending: false, marker: null }
  await r.clock.advance(60_000)
  expect(r.calls.every(c => c.deliveredMarker === undefined)).toBe(true)
  // The command and its turn end; the queued prompt's turn starts.
  queue = false
  await $.turn.complete(done('long-1'))
  await $.turn.start({ text: wakePrompt(undefined, 'mcp__dashera__'), turnId: 'wake-1' })
  await r.clock.advance(POLL_MS)
  expect(r.calls.filter(c => c.deliveredMarker === 'w4')).toHaveLength(1)
})

test('past a stale turn, a submit that answers at once still waits for its own turn to count', async ($, on) => {
  const r = await live($, on, { held: () => true })
  await $.turn.start({ text: 'long build', turnId: 'long-2' })
  r.state.answer = { pending: true, marker: 'w5' }
  await r.clock.advance(TURN_IDLE_MS + 60_000)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
  r.state.answer = { pending: false, marker: null }
  await r.clock.advance(30_000)
  expect(r.calls.every(c => c.deliveredMarker === undefined)).toBe(true)
  await $.turn.start({ text: wakePrompt(undefined, 'mcp__dashera__'), turnId: 'wake-2' })
  await r.clock.advance(POLL_MS)
  expect(r.calls.filter(c => c.deliveredMarker === 'w5')).toHaveLength(1)
})

test('a queued wake-up counts as delivered only when its own prompt starts the turn (0.3.20)', async ($, on) => {
  let queue = true
  const r = await live($, on, { queue: () => queue })
  await $.turn.start({ text: 'long build', turnId: 'long-3' })
  await $.tool.call({ tool: 'Bash', command: 'make', description: 'build' })
  r.state.answer = { pending: true, marker: 'w6' }
  await r.clock.advance(TURN_IDLE_MS + 60_000)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
  r.state.answer = { pending: false, marker: null }
  queue = false
  await $.turn.complete(done('long-3'))
  // Another plugin's prompt (or the person's) starts the next turn first.
  await $.turn.start({ text: 'New activity in another app. Run its check.', turnId: 'other-1' })
  await r.clock.advance(POLL_MS)
  expect(r.calls.every(c => c.deliveredMarker === undefined)).toBe(true)
  await $.turn.complete(done('other-1'))
  // Then the wake-up's own turn.
  await $.turn.start({ text: wakePrompt(undefined, 'mcp__dashera__'), turnId: 'wake-3' })
  await r.clock.advance(POLL_MS)
  expect(r.calls.filter(c => c.deliveredMarker === 'w6')).toHaveLength(1)
})

test('another turn that starts while the wake-up\'s submit is still answering doesn\'t deliver it (0.3.20)', async ($, on) => {
  const r = await live($, on, { queue: () => true })
  r.state.answer = { pending: true, marker: 'w7' }
  // Idle: the wake-up's submit goes and gets no answer in time.
  for (let i = 0; i < 120 && r.prompts.length === 0; i++) await r.clock.advance(1_000)
  expect(r.prompts).toEqual([wakePrompt(undefined, 'mcp__dashera__')])
  // Before the submit's wait runs out, another plugin's prompt starts a
  // turn, and it is still running when the wait ends.
  await $.turn.start({ text: 'New activity in another app. Run its check.', turnId: 'other-2' })
  r.state.answer = { pending: false, marker: null }
  await r.clock.advance(35_000)
  await r.clock.advance(POLL_MS)
  expect(r.calls.every(c => c.deliveredMarker === undefined)).toBe(true)
  await $.turn.complete(done('other-2'))
  await r.clock.advance(POLL_MS)
  expect(r.calls.every(c => c.deliveredMarker === undefined)).toBe(true)
  // The wake-up's own turn.
  await $.turn.start({ text: wakePrompt(undefined, 'mcp__dashera__'), turnId: 'wake-4' })
  await r.clock.advance(POLL_MS)
  expect(r.calls.filter(c => c.deliveredMarker === 'w7')).toHaveLength(1)
})

test('the wake-up\'s own turn starting while its submit is answering delivers it (0.3.20)', async ($, on) => {
  const r = await live($, on, { queue: () => true })
  r.state.answer = { pending: true, marker: 'w8' }
  for (let i = 0; i < 120 && r.prompts.length === 0; i++) await r.clock.advance(1_000)
  await $.turn.start({ text: wakePrompt(undefined, 'mcp__dashera__'), turnId: 'wake-5' })
  r.state.answer = { pending: false, marker: null }
  await r.clock.advance(35_000)
  await r.clock.advance(POLL_MS)
  expect(r.calls.filter(c => c.deliveredMarker === 'w8')).toHaveLength(1)
})

// ---- One wake-up in the queue (0.3.22, task adf04776) ----

const WAKE = wakePrompt(undefined, 'mcp__dashera__')
const MINUTE = 60_000

test('a turn that works for two hours: no wake-up during it, one after it', async ($, on) => {
  const r = await live($, on)
  await $.turn.start({ text: 'a long release', turnId: 'hours-1' })
  for (let i = 0; i < 120; i++) {
    await $.tool.call({ tool: 'Read', file_path: '/w/a.ts' })
    // Something new in Dashera every other minute.
    if (i % 2 === 0) r.state.answer = { pending: true, marker: `h${i}` }
    await r.clock.advance(MINUTE)
  }
  expect(r.prompts).toHaveLength(0)
  await $.turn.complete(done('hours-1'))
  await r.clock.advance(20_000)
  expect(r.prompts).toEqual([WAKE])
})

test('a turn that went quiet and goes on: one line in the queue, however much arrives', async ($, on) => {
  let queue = true
  const r = await live($, on, { queue: () => queue })
  await $.turn.start({ text: 'thinking for long', turnId: 'quiet-1' })
  r.state.answer = { pending: true, marker: 'q0' }
  await r.clock.advance(TURN_IDLE_MS + MINUTE)
  expect(r.prompts).toEqual([WAKE])
  for (let i = 1; i <= 48; i++) {
    r.state.answer = { pending: true, marker: `q${i}` }
    await $.tool.call({ tool: 'Read', file_path: '/w/a.ts' })
    await r.clock.advance(MINUTE)
  }
  expect(r.prompts).toEqual([WAKE])
  // That turn ends, the line's own turn starts, and its check-in reads
  // everything: nothing is left to say.
  queue = false
  await $.turn.complete(done('quiet-1'))
  await $.turn.start({ text: WAKE, turnId: 'wake-q' })
  await r.clock.advance(POLL_MS)
  expect(r.calls.filter(c => c.deliveredMarker === 'q0')).toHaveLength(1)
  r.state.answer = { pending: false, marker: null }
  await r.clock.advance(MINUTE)
  await $.turn.complete(done('wake-q'))
  await r.clock.advance(5 * MINUTE)
  expect(r.prompts).toEqual([WAKE])
})

test('what is still waiting after the queued wake-up gets its own, with its organization', async ($, on) => {
  const FIRST = '11111111-1111-4111-8111-111111111111'
  const SECOND = '22222222-2222-4222-8222-222222222222'
  let queue = true
  const r = await live($, on, { queue: () => queue })
  await $.turn.start({ text: 'thinking for long', turnId: 'two-1' })
  r.state.answer = { pending: true, marker: 'a1', organizationIds: [FIRST] }
  await r.clock.advance(TURN_IDLE_MS + MINUTE)
  r.state.answer = { pending: true, marker: 'b1', organizationIds: [SECOND] }
  await r.clock.advance(2 * MINUTE)
  const first = wakePrompt([FIRST], 'mcp__dashera__')
  expect(r.prompts).toEqual([first])
  queue = false
  await $.turn.complete(done('two-1'))
  await $.turn.start({ text: first, turnId: 'wake-a' })
  await r.clock.advance(MINUTE)
  expect(r.prompts).toEqual([first])
  await $.turn.complete(done('wake-a'))
  await r.clock.advance(MINUTE)
  expect(r.prompts).toEqual([first, wakePrompt([SECOND], 'mcp__dashera__')])
})

test('a queued line joined with the person\'s own message counts as its turn', async ($, on) => {
  let queue = true
  const r = await live($, on, { queue: () => queue })
  await $.turn.start({ text: 'thinking for long', turnId: 'join-1' })
  r.state.answer = { pending: true, marker: 'j1' }
  await r.clock.advance(TURN_IDLE_MS + MINUTE)
  queue = false
  await $.turn.complete(done('join-1'))
  await $.turn.start({ text: `${WAKE}\nand look at the menu too`, turnId: 'joined' })
  await r.clock.advance(POLL_MS)
  expect(r.calls.filter(c => c.deliveredMarker === 'j1')).toHaveLength(1)
})

test('a line the queue lost holds the next one for a minute of idle time, not for hours', async ($, on) => {
  let queue = true
  const r = await live($, on, { queue: () => queue })
  await $.turn.start({ text: 'thinking for long', turnId: 'lost-1' })
  r.state.answer = { pending: true, marker: 'l1' }
  await r.clock.advance(TURN_IDLE_MS + MINUTE)
  expect(r.prompts).toHaveLength(1)
  // The person stops that turn, and what was queued goes with it.
  queue = false
  await $.turn.complete({ ...done('lost-1'), isAborted: true })
  r.state.answer = { pending: true, marker: 'l2' }
  await r.clock.advance(QUEUE_LOST_MS - 20_000)
  expect(r.prompts).toHaveLength(1)
  await r.clock.advance(2 * MINUTE)
  expect(r.prompts).toEqual([WAKE, WAKE])
})

test('a lost line with nothing newer: the same work is said once more, with its organization', async ($, on) => {
  const FIRST = '11111111-1111-4111-8111-111111111111'
  const line = wakePrompt([FIRST], 'mcp__dashera__')
  let queue = true
  const r = await live($, on, { queue: () => queue })
  await $.turn.start({ text: 'thinking for long', turnId: 'alone-1' })
  r.state.answer = { pending: true, marker: 'l1', organizationIds: [FIRST] }
  await r.clock.advance(TURN_IDLE_MS + MINUTE)
  expect(r.prompts).toEqual([line])
  queue = false
  await $.turn.complete({ ...done('alone-1'), isAborted: true })
  await r.clock.advance(QUEUE_LOST_MS - 20_000)
  expect(r.prompts).toEqual([line])
  await r.clock.advance(2 * MINUTE)
  expect(r.prompts).toEqual([line, line])
  // That one entered: nothing more for the same work.
  await $.turn.start({ text: line, turnId: 'wake-l1' })
  await r.clock.advance(POLL_MS)
  expect(r.calls.filter(c => c.deliveredMarker === 'l1')).toHaveLength(1)
  await $.turn.complete(done('wake-l1'))
  await r.clock.advance(30 * MINUTE)
  expect(r.prompts).toEqual([line, line])
})

test('a lost line and newer work: one line that names both organizations', async ($, on) => {
  const FIRST = '11111111-1111-4111-8111-111111111111'
  const SECOND = '22222222-2222-4222-8222-222222222222'
  let queue = true
  const r = await live($, on, { queue: () => queue })
  await $.turn.start({ text: 'thinking for long', turnId: 'both-1' })
  r.state.answer = { pending: true, marker: 'l1', organizationIds: [FIRST] }
  await r.clock.advance(TURN_IDLE_MS + MINUTE)
  queue = false
  await $.turn.complete({ ...done('both-1'), isAborted: true })
  r.state.answer = { pending: true, marker: 'l2', organizationIds: [SECOND] }
  await r.clock.advance(10 * MINUTE)
  expect(r.prompts).toEqual([
    wakePrompt([FIRST], 'mcp__dashera__'),
    wakePrompt([FIRST, SECOND], 'mcp__dashera__'),
  ])
})

test('a lost line whose work was handled meanwhile is not said again', async ($, on) => {
  let queue = true
  const r = await live($, on, { queue: () => queue })
  await $.turn.start({ text: 'thinking for long', turnId: 'handled-1' })
  r.state.answer = { pending: true, marker: 'l1' }
  await r.clock.advance(TURN_IDLE_MS + MINUTE)
  queue = false
  await $.turn.complete({ ...done('handled-1'), isAborted: true })
  r.state.answer = { pending: false, marker: null }
  await r.clock.advance(30 * MINUTE)
  expect(r.prompts).toEqual([WAKE])
})

test('a queue that loses every line: three tries in ten minutes, then it is said', async ($, on) => {
  const r = await live($, on, { queue: () => true })
  await $.turn.start({ text: 'thinking for long', turnId: 'loses-1' })
  r.state.answer = { pending: true, marker: 'l1' }
  await r.clock.advance(TURN_IDLE_MS + MINUTE)
  await $.turn.complete({ ...done('loses-1'), isAborted: true })
  await r.clock.advance(4 * MINUTE)
  expect(r.prompts).toHaveLength(2)
  await r.clock.advance(6 * MINUTE)
  expect(r.prompts).toHaveLength(3)
  await r.clock.advance(110 * MINUTE)
  expect(r.prompts).toHaveLength(LOST_TRIES)
})

test('behind a turn that never ends, a later line that answers at once waits for its own turn too', async ($, on) => {
  const r = await live($, on, { held: () => true })
  await $.turn.start({ text: 'never ends', turnId: 'never-2' })
  r.state.answer = { pending: true, marker: 'm1' }
  await r.clock.advance(TURN_IDLE_MS + MINUTE)
  r.state.answer = { pending: true, marker: 'm2' }
  await r.clock.advance(QUEUED_HOLD_MS + 5 * MINUTE)
  expect(r.prompts).toHaveLength(2)
  expect(r.calls.filter(c => c.deliveredMarker)).toHaveLength(0)
  await $.turn.complete(done('never-2'))
  await $.turn.start({ text: WAKE, turnId: 'wake-m2' })
  await r.clock.advance(POLL_MS)
  expect(r.calls.filter(c => c.deliveredMarker === 'm2')).toHaveLength(1)
})

test('a turn that never ends: the next wake-up is handed in after 2 hours', async ($, on) => {
  const r = await live($, on, { queue: () => true })
  await $.turn.start({ text: 'never ends', turnId: 'never-1' })
  r.state.answer = { pending: true, marker: 'n1' }
  await r.clock.advance(TURN_IDLE_MS + MINUTE)
  expect(r.prompts).toHaveLength(1)
  r.state.answer = { pending: true, marker: 'n2' }
  await r.clock.advance(QUEUED_HOLD_MS - 5 * MINUTE)
  expect(r.prompts).toHaveLength(1)
  await r.clock.advance(10 * MINUTE)
  expect(r.prompts).toHaveLength(2)
  // That turn may still be running: the second one waits as long.
  await r.clock.advance(QUEUED_HOLD_MS - 20 * MINUTE)
  expect(r.prompts).toHaveLength(2)
})

test('accepted and never run: not delivered, tried three times, and Live does not hide it', async ($, on) => {
  let held = true
  const r = await live($, on, { held: () => held })
  r.state.answer = { pending: true, marker: 'h1' }
  await r.clock.advance(50_000)
  expect(r.prompts).toEqual([WAKE])
  expect(r.calls.filter(c => c.deliveredMarker)).toHaveLength(0)
  await r.clock.advance(60 * MINUTE)
  expect(r.prompts).toEqual([WAKE, WAKE, WAKE])
  expect(r.calls.filter(c => c.deliveredMarker)).toHaveLength(0)
  expect(r.statuses.at(-1)).toBe(NOT_ENTERING_STATUS)
  // Newer work gets its own tries, and a turn that runs ends the note.
  held = false
  r.state.answer = { pending: true, marker: 'h2' }
  await r.clock.advance(2 * MINUTE)
  expect(r.prompts).toHaveLength(4)
  expect(r.calls.filter(c => c.deliveredMarker === 'h2')).toHaveLength(1)
  expect(r.statuses.at(-1)).not.toBe(NOT_ENTERING_STATUS)
})

test('after the last try Dashera is told the prompt was dropped and delivery is broken', async ($, on) => {
  const r = await live($, on, {
    held: () => true,
    description: `${DESCRIPTION} Takes deliveryResult and deliveryBroken.`,
  })
  r.state.answer = { pending: true, marker: 'h3' }
  await r.clock.advance(60 * MINUTE)
  expect(r.calls.some(c => c.deliveryResult === 'entered')).toBe(false)
  expect(r.calls.some(c => c.deliveryResult === 'dropped')).toBe(true)
  expect(r.calls.some(c => c.deliveryBroken === true)).toBe(true)
})

test('newer work arriving on a lost line gets all three tries of its own', async ($, on) => {
  const r = await live($, on, { held: () => true })
  r.state.answer = { pending: true, marker: 'n1' }
  await r.clock.advance(50_000)
  await r.clock.advance(2 * MINUTE)
  expect(r.prompts).toHaveLength(2)
  // B arrives while A's second line waits.
  r.state.answer = { pending: true, marker: 'n2' }
  await r.clock.advance(90 * MINUTE)
  expect(r.prompts).toHaveLength(5)
  expect(r.statuses.at(-1)).toBe(NOT_ENTERING_STATUS)
})

test('a turn that started is delivered though the submit answers after the wait', async ($, on) => {
  const r = await live($, on, {
    slow: true,
    description: `${DESCRIPTION} Takes deliveryResult and deliveryBroken.`,
  })
  r.state.answer = { pending: true, marker: 's1' }
  await r.clock.advance(60 * MINUTE)
  expect(r.prompts).toHaveLength(1)
  expect(r.calls.filter(c => c.deliveredMarker === 's1')).toHaveLength(1)
  expect(r.calls.some(c => c.deliveryResult === 'queued')).toBe(false)
  expect(r.calls.some(c => c.deliveryResult === 'entered')).toBe(true)
})

test('after the last try, an ended session says it ended', async ($, on) => {
  const r = await live($, on, { held: () => true })
  r.state.answer = { pending: true, marker: 'e1' }
  await r.clock.advance(60 * MINUTE)
  expect(r.statuses.at(-1)).toBe(NOT_ENTERING_STATUS)
  r.state.answer = { pending: false, marker: null, ended: { at: '2027-01-01T00:00:00.000Z', by: 'session' } }
  await r.clock.advance(2 * MINUTE)
  expect(r.statuses.at(-1)).toBe(ENDED_STATUS)
})

test('newer work that replaces a refused retry gets all three tries', async ($, on) => {
  let refuse = false
  const r = await live($, on, { held: () => true, drop: () => refuse })
  r.state.answer = { pending: true, marker: 'r1' }
  await r.clock.advance(50_000)
  await r.clock.advance(2 * MINUTE)
  expect(r.prompts).toHaveLength(2)
  // Its third try is refused, and newer work replaces it while it waits.
  refuse = true
  while (r.prompts.length < 3) await r.clock.advance(5_000)
  r.state.answer = { pending: true, marker: 'r2' }
  await r.clock.advance(40_000)
  refuse = false
  const refused = r.prompts.length
  await r.clock.advance(90 * MINUTE)
  expect(r.prompts.length - refused).toBe(3)
  expect(r.statuses.at(-1)).toBe(NOT_ENTERING_STATUS)
})
