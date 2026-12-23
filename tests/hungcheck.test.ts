import { expect, mock, test } from 'claude-code/testing'
import type { LiveCopyLease } from '../types'
import { checkIsStuck, POLL_MS, STUCK_CHECK_MS, TOOL_LIST_TIMEOUT_MS, WAIT_TIMEOUT_MS } from '../hooks/register'
import { trustDashera, withCheckIn } from './trust'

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
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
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
