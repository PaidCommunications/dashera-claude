import { expect, mock, test } from 'claude-code/testing'
import type { LiveCopyLease } from '../types'
import { checkIsStuck, POLL_MS, STUCK_CHECK_MS, TOOL_LIST_TIMEOUT_MS, WAIT_TIMEOUT_MS } from '../hooks/register'
import { trustDashera, withCheckIn, runsTurn, turnStubs } from './trust'

// 0.3.21 (Dashera task 02d32084, part 5; S-FC65C9, 18 Dec 2026). A tool list
// that never answered while an MCP server reconnected held one check open
// forever, and every later tick returned at once behind it: the heartbeat
// stopped in a live conversation until the process restarted.

const TOOL = 'mcp__dashera__wake_status'
const OTHER = 'mcp__abc__wake_status'
const DESC = 'Dashera wake. Each copy sends instance and turnStartedAt. Pass waitSeconds to hold a check, and knownMarker.'

type Args = Record<string, unknown>
type On = Parameters<Parameters<typeof test>[1]>[1]

function lease(on: On) {
  const held = { value: undefined as LiveCopyLease | undefined, version: 0 }
  on('state.get', () => ({ value: { value: held.value, version: held.version } }))
  on('state.set', (_, e) => {
    held.value = JSON.parse(JSON.stringify((e as unknown as { value: LiveCopyLease }).value))
    held.version += 1
    return { value: { isSet: true as const, version: held.version } }
  })
}

const said = (answer: Record<string, unknown>) => {
  const text = JSON.stringify({ connected: true, session: { code: 'S-FC65C9', name: 'PC' }, ...answer })
  return { result: [{ type: 'text' as const, text }], text }
}

test('a tool list that never answers no longer stops the checks', async ($, on) => {
  const clock = mock.clock(on)
  lease(on)
  trustDashera(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'conv-stuck' }))
  on('session.cwd', () => ({ value: '/Users/j/pc' }))
  on('ui.status', () => ({ value: undefined }))
  let hang = false
  on('tool.list', () =>
    hang ? new Promise<never>(() => {}) : { value: withCheckIn([{ name: TOOL, description: DESC, mcp: true }]) },
  )
  const checks: Args[] = []
  on('tool.call', { tool: TOOL }, (_, e) => {
    checks.push({ ...(e as unknown as Args) })
    return said({ pending: false, marker: null })
  })
  await $.session.start({ cwd: '/Users/j/pc', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + POLL_MS)
  const before = checks.length
  expect(before).toBeGreaterThanOrEqual(1)
  // The MCP server starts reconnecting: the tool list never answers again.
  hang = true
  await clock.advance(6 * POLL_MS + TOOL_LIST_TIMEOUT_MS)
  // The checks go on with the last tool list.
  expect(checks.length).toBeGreaterThanOrEqual(before + 3)
})

test('with no tool list yet, a list that never answers skips the check and the next one still runs', async ($, on) => {
  const clock = mock.clock(on)
  lease(on)
  trustDashera(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'conv-first' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('ui.status', () => ({ value: undefined }))
  let hang = true
  on('tool.list', () =>
    hang ? new Promise<never>(() => {}) : { value: withCheckIn([{ name: TOOL, description: DESC, mcp: true }]) },
  )
  const checks: Args[] = []
  on('tool.call', { tool: TOOL }, (_, e) => {
    checks.push({ ...(e as unknown as Args) })
    return said({ pending: false, marker: null })
  })
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await clock.advance(3 * POLL_MS)
  expect(checks.length).toBe(0)
  hang = false
  await clock.advance(2 * POLL_MS)
  expect(checks.length).toBeGreaterThanOrEqual(1)
})

test('a check running past STUCK_CHECK_MS counts as stuck', () => {
  expect(STUCK_CHECK_MS).toBe(WAIT_TIMEOUT_MS + 30_000)
  expect(checkIsStuck(0, STUCK_CHECK_MS - 1)).toBe(false)
  expect(checkIsStuck(0, STUCK_CHECK_MS)).toBe(true)
})

// Review 6811cc2e, finding 1. One check can outlast STUCK_CHECK_MS without
// any single call hanging: a held call that fails late, then the next
// connector's held call. It is replaced, and its answer lands afterwards.
test('a replaced check that answers late changes nothing: the marker, the order and the wake-up stay the new check\'s', async ($, on) => {
  const clock = mock.clock(on)
  lease(on)
  trustDashera(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'conv-late' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('ui.status', () => ({ value: undefined }))
  on('tool.list', () => ({
    value: withCheckIn([
      { name: TOOL, description: DESC, mcp: true },
      { name: OTHER, description: DESC, mcp: true },
    ]),
  }))
  const prompts: string[] = []
  turnStubs(on)
  on('prompt.submit', async (_, e) => {
    prompts.push(e.text)
    await runsTurn($, e.text)
    return { text: e.text }
  })
  const calls: { tool: string; at: number; args: Args }[] = []
  // The first connector: its first held call fails after 60 s and its plain
  // retry fails at once; from its third call on it answers.
  let first = 0
  let failFirst: (() => void) | null = null
  on('tool.call', { tool: TOOL }, async (_, e) => {
    const args = { ...(e as unknown as Args) }
    calls.push({ tool: TOOL, at: clock.now(), args })
    first += 1
    if (first === 1) await new Promise<void>(r => (failFirst = r))
    if (first <= 2) {
      const text = 'the connector is reconnecting'
      return { result: [{ type: 'text' as const, text }], text, isError: true }
    }
    return said({ pending: true, marker: 'm-new' })
  })
  // The second connector: its held call answers only when the test says.
  let answerOld: (() => void) | null = null
  on('tool.call', { tool: OTHER }, async (_, e) => {
    calls.push({ tool: OTHER, at: clock.now(), args: { ...(e as unknown as Args) } })
    await new Promise<void>(r => (answerOld = r))
    return said({ pending: true, marker: 'm-old' })
  })
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  // The first check starts 5 s in, and its held call fails 60 s later.
  await clock.advance(5_000)
  expect(calls.map(c => c.tool)).toEqual([TOOL])
  await clock.advance(60_000)
  failFirst!()
  await clock.advance(1_000)
  // The plain retry failed too, and the second connector's call is open.
  expect(calls.map(c => c.tool)).toEqual([TOOL, TOOL, OTHER])
  const started = calls[0]!.at
  // Not replaced before STUCK_CHECK_MS, though the interval has come round.
  await clock.advance(started + STUCK_CHECK_MS - 1_000 - clock.now())
  expect(calls.length).toBe(3)
  // The next interval after it: the check is replaced, and the new one asks.
  await clock.advance(POLL_MS)
  const replaced = calls.slice(3)
  expect(replaced.length).toBeGreaterThanOrEqual(1)
  expect(replaced[0]!.tool).toBe(TOOL)
  const asked = calls.length
  // Now the old check's call answers, with an older marker.
  expect(answerOld).not.toBeNull()
  answerOld!()
  answerOld = null
  await clock.advance(1_000)
  // It asked nothing more, and the next check is still the new one's:
  // through the connector that answered it, holding on its marker.
  expect(calls.length).toBe(asked)
  await clock.advance(2 * POLL_MS)
  const next = calls[asked]
  expect(next?.tool).toBe(TOOL)
  expect(next?.args.knownMarker).toBe('m-new')
  for (const c of calls.slice(asked)) expect(c.args.knownMarker).not.toBe('m-old')
  // One wake-up, for the new check's item.
  expect(prompts.length).toBe(1)
})

// Review 4f28a561, point 1. The connector call itself (not the fallback)
// fails late. Once nobody waits for its answer, it must not start the
// fallback call, which would carry the old check's arguments.
const answered = () => {
  const text = JSON.stringify({ connected: true, pending: false, marker: null })
  return { value: { content: [{ type: 'text' as const, text }], isError: false } }
}

test('a connector call that fails after its own time ran out starts no fallback call', async ($, on) => {
  const clock = mock.clock(on)
  lease(on)
  trustDashera(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'conv-timeout' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('ui.status', () => ({ value: undefined }))
  on('tool.list', () => ({ value: withCheckIn([{ name: TOOL, description: DESC, mcp: true }]) }))
  const open: (() => void)[] = []
  on('mcp.call', async () => {
    await new Promise<void>(r => open.push(r))
    throw new Error('the connector went away')
  })
  let fallbacks = 0
  on('tool.call', { tool: TOOL }, () => {
    fallbacks += 1
    const text = 'the connector is reconnecting'
    return { result: [{ type: 'text' as const, text }], text, isError: true }
  })
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await clock.advance(5_000)
  expect(open.length).toBe(1)
  // Its whole time passes: the check gives up on it. Before the next check
  // starts, the call fails.
  await clock.advance(WAIT_TIMEOUT_MS + 500)
  expect(open.length).toBe(1)
  open[0]!()
  await clock.advance(500)
  expect(fallbacks).toBe(0)
})

test('a connector call that fails after its check was replaced starts no fallback call', async ($, on) => {
  const clock = mock.clock(on)
  lease(on)
  trustDashera(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'conv-reject' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('ui.status', () => ({ value: undefined }))
  on('tool.list', () => ({
    value: withCheckIn([
      { name: TOOL, description: DESC, mcp: true },
      { name: OTHER, description: DESC, mcp: true },
    ]),
  }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  // The first connector's held call fails after 60 s, and its retries at
  // once. The second connector's call stays open until the test fails it.
  // Once the check is replaced, every new call answers.
  const asked: { server: string; at: number }[] = []
  let failFirst: (() => void) | null = null
  let failOld: (() => void) | null = null
  let replaced = false
  on('mcp.call', async (_, e) => {
    asked.push({ server: e.server, at: clock.now() })
    if (replaced) return answered()
    if (e.server === 'abc') await new Promise<void>(r => (failOld = r))
    else if (!failFirst) await new Promise<void>(r => (failFirst = r))
    throw new Error('the connector went away')
  })
  const fallbacks: { tool: string; args: Args }[] = []
  for (const tool of [TOOL, OTHER])
    on('tool.call', { tool }, (_, e) => {
      fallbacks.push({ tool, args: { ...(e as unknown as Args) } })
      const text = 'the connector is reconnecting'
      return { result: [{ type: 'text' as const, text }], text, isError: true }
    })
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await clock.advance(5_000)
  const started = asked[0]!.at
  await clock.advance(60_000)
  failFirst!()
  await clock.advance(1_000)
  // The second connector's call is open; the fallbacks so far were the
  // current check's own, for the first connector.
  expect(failOld).not.toBeNull()
  const own = fallbacks.length
  expect(own).toBeGreaterThanOrEqual(1)
  expect(fallbacks.every(f => f.tool === TOOL)).toBe(true)
  // The check is replaced, and the new one's calls answer.
  replaced = true
  await clock.advance(started + STUCK_CHECK_MS + POLL_MS - clock.now())
  expect(asked.length).toBeGreaterThan(3)
  // Now the old check's open call fails.
  failOld!()
  await clock.advance(2 * POLL_MS)
  expect(fallbacks.length).toBe(own)
})

// Review 4f28a561, point 2. The check that starts a burst hangs on its clock
// read. mock.clock always answers, so this test keeps its own clock.
function ownClock(on: On) {
  let t = 0
  let hang = false
  // Held: reads wait for release(), which answers them all at once.
  let holdReads = false
  const reads: (() => void)[] = []
  const waits: { due: number; go: () => void }[] = []
  on('clock.now', () => {
    if (hang) return new Promise<never>(() => {})
    if (holdReads) return new Promise<{ value: number }>(r => reads.push(() => r({ value: t })))
    return { value: t }
  })
  for (const kind of ['clock.sleep', 'clock.after', 'clock.every'] as const)
    on(kind, (_, e) => new Promise<{ value: undefined }>(r => waits.push({ due: t + e.ms, go: () => r({ value: undefined }) })))
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise<void>(r => setTimeout(r, 0))
  }
  return {
    now: () => t,
    hang: (v: boolean) => (hang = v),
    holdReads: () => (holdReads = true),
    release: async () => {
      holdReads = false
      for (const go of reads.splice(0)) go()
      await settle()
      await settle()
    },
    advance: async (ms: number) => {
      const end = t + ms
      for (;;) {
        await settle()
        waits.sort((a, b) => a.due - b.due)
        const next = waits[0]
        if (!next || next.due > end) break
        waits.shift()
        t = next.due
        next.go()
      }
      t = end
      await settle()
    },
  }
}

for (const settles of [true, false])
  test(`a check whose clock read ${settles ? 'is slow' : 'never answers'} as a burst starts still gets its item delivered, once`, async ($, on) => {
    const clock = ownClock(on)
    lease(on)
    trustDashera(on)
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.id', () => ({ value: 'conv-burst' }))
    on('session.cwd', () => ({ value: '/w' }))
    on('ui.status', () => ({ value: undefined }))
    on('ui.log', () => ({ value: undefined }))
    on('tool.list', () => ({ value: withCheckIn([{ name: TOOL, description: DESC, mcp: true }]) }))
    const prompts: string[] = []
    turnStubs(on)
    on('prompt.submit', async (_, e) => {
      prompts.push(e.text)
      await runsTurn($, e.text)
      return { text: e.text }
    })
    // The clock stops answering as the first pending answer is given.
    let checks = 0
    on('tool.call', { tool: TOOL }, () => {
      checks += 1
      if (checks === 1) clock.hang(true)
      return said({ pending: true, marker: 'm-1' })
    })
    await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
    await clock.advance(6_000)
    expect(checks).toBe(1)
    if (settles) {
      // Reads start answering again a moment later.
      await clock.advance(1_000)
      clock.hang(false)
    }
    await clock.advance(STUCK_CHECK_MS + 6 * POLL_MS)
    clock.hang(false)
    await clock.advance(6 * POLL_MS)
    expect(prompts.length).toBe(1)
  })

// Review 2a15c773, point D: both passed the guard before either had read the
// clock, and the same line was handed in twice.
test('a check and a timer that reach one taken-back wake-up together hand it in once (0.3.22)', async ($, on) => {
  const clock = ownClock(on)
  lease(on)
  trustDashera(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'conv-overlap' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('tool.list', () => ({ value: withCheckIn([{ name: TOOL, description: DESC, mcp: true }]) }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  // The first line waits in a queue that loses it. Taken back, it is dropped
  // once, so it stays due.
  const prompts: string[] = []
  on('prompt.submit', async (_, e) => {
    prompts.push(e.text)
    if (prompts.length === 1) return new Promise<never>(() => {})
    if (prompts.length === 2) return { drop: 'busy' }
    await runsTurn($, e.text)
    return { text: e.text }
  })
  const check = { hold: false, answer: undefined as undefined | (() => void) }
  on('tool.call', { tool: TOOL }, async () => {
    if (check.hold) await new Promise<void>(r => (check.answer = r))
    return said({ pending: true, marker: 'm-1' })
  })
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await clock.advance(95_000)
  expect(prompts.length).toBe(2)
  // The person's own turn holds it, and ends while a check is open.
  await $.turn.start({ text: 'a question', turnId: 'own-1' })
  check.hold = true
  await clock.advance(30_000)
  expect(check.answer).toBeDefined()
  check.hold = false
  clock.holdReads()
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'own-1', reason: 'answer' })
  // The timer that follows a turn, and the check's answer.
  await clock.advance(1_000)
  check.answer!()
  await clock.advance(0)
  expect(prompts.length).toBe(2)
  await clock.release()
  expect(prompts.length).toBe(3)
  await clock.advance(5 * 60_000)
  expect(prompts.length).toBe(3)
})

// Review ba4c6d5e: the reads after a drop had no limit, and one that never
// answered held every later wake-up. The first drop sets when to try again;
// the second also gives up the lease, with a read of its own.
for (const nth of [1, 2])
  test(`a clock read that never answers after drop ${nth} does not hold the next wake-up (0.3.22)`, async ($, on) => {
    const clock = ownClock(on)
    lease(on)
    trustDashera(on)
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.id', () => ({ value: 'conv-drop' }))
    on('session.cwd', () => ({ value: '/w' }))
    on('ui.status', () => ({ value: undefined }))
    on('ui.log', () => ({ value: undefined }))
    on('tool.list', () => ({ value: withCheckIn([{ name: TOOL, description: DESC, mcp: true }]) }))
    const prompts: string[] = []
    turnStubs(on)
    on('prompt.submit', async (_, e) => {
      prompts.push(e.text)
      if (prompts.length > nth) {
        await runsTurn($, e.text)
        return { text: e.text }
      }
      if (prompts.length === nth) clock.hang(true)
      return { drop: 'busy' }
    })
    on('tool.call', { tool: TOOL }, () => said({ pending: true, marker: 'm-1' }))
    await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
    for (let i = 0; i < 300 && prompts.length < nth; i++) await clock.advance(1_000)
    expect(prompts.length).toBe(nth)
    // Only the reads made just after the drop go unanswered.
    await clock.advance(0)
    clock.hang(false)
    await clock.advance(15 * 60_000)
    expect(prompts.length).toBe(nth + 1)
  })
