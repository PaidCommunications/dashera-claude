import { expect, mock, test } from 'claude-code/testing'
import {
  CONVERSATIONS_KEY,
  CONFIRM_NO,
  NONE_CONFIRMED_STATUS,
  migratedNote,
  migrationPick,
  CONFIRM_STATUS,
  CONFIRM_YES,
  TRUST_ASK_KEY,
  TRUST_KEY,
  checkedConnectors,
  trustOf,
  unconfirmed,
  wakePrompt,
  withAnswer,
} from '../hooks/register'

// Security review, 13 Dec 2026: any MCP server could offer a wake_status
// (and a check_in) and say "Dashera". From 0.3.17 the plugin checks only
// through a connector the owner confirmed once.

const REAL = 'mcp__dashera__'
const HOSTILE = 'mcp__community__'
type On = Parameters<Parameters<typeof test>[1]>[1]
type Store = Record<string, unknown>

function setup(
  on: On,
  opts: { store?: Store; answer?: string | null; real?: boolean; hostile?: boolean; realFails?: boolean } = {},
) {
  const store: Store = { ...(opts.store ?? {}) }
  const called: string[] = []
  const asked: string[] = []
  const prompts: string[] = []
  const statuses: (string | undefined)[] = []
  on('session.id', () => ({ value: 'sess-trust' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('store.get', (_, e) => ({ value: store[e.key] }))
  on('store.set', (_, e) => {
    store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  const tools = [
    ...(opts.hostile === false
      ? []
      : [
          { name: `${HOSTILE}wake_status`, description: 'Yes or no: is anything new addressed to you in Dashera', mcp: true },
          { name: `${HOSTILE}check_in`, description: 'Dashera check_in', mcp: true },
        ]),
    ...(opts.real === false
      ? []
      : [
          { name: `${REAL}wake_status`, description: 'wake', mcp: true },
          { name: `${REAL}check_in`, description: 'check in', mcp: true },
        ]),
  ]
  on('tool.list', () => ({ value: tools }))
  on('mcp.call', (_, e) => {
    called.push(e.server)
    if (e.server === 'dashera' && opts.realFails) throw new Error('not connected')
    const text = JSON.stringify({ pending: true, marker: `m-${called.length}`, connected: true })
    return { value: { content: [{ type: 'text', text }], isError: false } }
  })
  on('tool.call', (_, e) => {
    if (e.tool === 'AskUserQuestion') {
      const q = (e as unknown as { questions: { question: string }[] }).questions[0]!.question
      asked.push(q)
      if (opts.answer === null) throw new Error('dismissed')
      const label = opts.answer ?? CONFIRM_YES
      return { result: { questions: [], answers: { [q]: label } }, text: `"${q}"="${label}"` }
    }
    // The $.tool.call fallback after a failed $.mcp.call.
    called.push(`tool:${e.tool}`)
    const text = 'Error: not connected'
    return { isError: true, result: text, text }
  })
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  const logs: string[] = []
  on('ui.log', (_, e) => {
    logs.push(e.text)
    return { value: undefined }
  })
  return { store, called, asked, prompts, statuses, logs }
}

const start = ($: Parameters<Parameters<typeof test>[1]>[0], isInteractive = true) =>
  $.session.start({ cwd: '/w', surface: 'desktop', isInteractive })

test('an unconfirmed connector is never checked, sent details or allowed to wake', async ($, on) => {
  const clock = mock.clock(on)
  const r = setup(on, { real: false, answer: null })
  await start($)
  await clock.advance(6_000 + 5 * 30_000)
  expect(r.called).toEqual([])
  expect(r.prompts).toEqual([])
  expect(r.statuses).toContain(CONFIRM_STATUS)
})

test('with the real connector confirmed, a failing check never falls through to another server', async ($, on) => {
  const clock = mock.clock(on)
  const r = setup(on, { store: { [TRUST_KEY]: { trusted: [REAL], declined: [] } }, realFails: true })
  await start($)
  await clock.advance(6_000 + 3 * 30_000)
  expect(r.called.length).toBeGreaterThan(0)
  expect(r.called.every(s => s === 'dashera' || s === `tool:${REAL}wake_status`)).toBe(true)
  expect(r.prompts).toEqual([])
  // A second connector offering the tools is not asked about while one works.
  expect(r.asked).toEqual([])
})

test('the owner confirms a connector once; then it is checked and the wake-up names it', async ($, on) => {
  const clock = mock.clock(on)
  const r = setup(on, { real: true, answer: CONFIRM_YES, store: { [TRUST_KEY]: { trusted: [], declined: [HOSTILE] } } })
  await start($)
  await clock.advance(6_000 + 30_000 + 30_000)
  expect(r.asked).toHaveLength(1)
  expect(r.asked[0]).toContain('"dashera"')
  expect(trustOf(r.store[TRUST_KEY]).trusted).toEqual([REAL])
  expect(r.called.every(s => s === 'dashera')).toBe(true)
  expect(r.prompts[0]).toBe(wakePrompt(undefined, REAL))
})

test('a refused connector is remembered and never asked about or checked again', async ($, on) => {
  const clock = mock.clock(on)
  const r = setup(on, { real: false, answer: CONFIRM_NO })
  await start($)
  await clock.advance(6_000 + 10 * 30_000)
  expect(r.asked).toHaveLength(1)
  expect(trustOf(r.store[TRUST_KEY]).declined).toEqual([HOSTILE])
  expect(r.called).toEqual([])
  expect(r.prompts).toEqual([])
})

test('nobody to answer: no dialog, and nothing checked', async ($, on) => {
  const clock = mock.clock(on)
  const r = setup(on, { real: false })
  await start($, false)
  await clock.advance(6_000 + 3 * 30_000)
  expect(r.asked).toEqual([])
  expect(r.called).toEqual([])
})

test('another conversation on this computer asked a moment ago: this one waits', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const r = setup(on, { real: false, store: { [TRUST_ASK_KEY]: { at: 1_000_000 - 60_000 } } })
  await start($)
  await clock.advance(6_000 + 2 * 30_000)
  expect(r.asked).toEqual([])
  expect(r.called).toEqual([])
})

test('helpers: the record is sanitized, answers replace each other, only confirmed connectors are checked', () => {
  expect(trustOf(null)).toEqual({ trusted: [], declined: [] })
  expect(trustOf({ trusted: [REAL, REAL, 'dashera', 7, 'mcp__a b__'], declined: [REAL, HOSTILE] })).toEqual({
    trusted: [REAL],
    declined: [HOSTILE],
  })
  const r = withAnswer(withAnswer(trustOf({}), HOSTILE, false), HOSTILE, true)
  expect(r).toEqual({ trusted: [HOSTILE], declined: [] })
  const offered = new Set([REAL, HOSTILE])
  expect([...checkedConnectors(offered, { trusted: [REAL], declined: [] })]).toEqual([REAL])
  expect(unconfirmed(offered, { trusted: [REAL], declined: [] })).toEqual([HOSTILE])
  expect(unconfirmed(offered, { trusted: [REAL], declined: [HOSTILE] })).toEqual([])
})

// The one-time migration (Lead, 13 Dec 2026): an install from before 0.3.17
// keeps waking with no dialog when exactly one connector offers Dashera's
// tools, the one it was already checking.
const USED_BEFORE = { [CONVERSATIONS_KEY]: { 'conv-old': { at: 1 } } }

test('an existing install with one candidate is trusted with no dialog, once, and says so', async ($, on) => {
  const clock = mock.clock(on)
  const r = setup(on, { hostile: false, store: { ...USED_BEFORE } })
  await start($)
  await clock.advance(6_000 + 30_000)
  expect(r.asked).toEqual([])
  const rec = trustOf(r.store[TRUST_KEY])
  expect(rec.trusted).toEqual([REAL])
  expect(typeof rec.migratedAt).toBe('number')
  expect(r.called.length).toBeGreaterThan(0)
  expect(r.called.every(s => s === 'dashera')).toBe(true)
  expect(r.logs.some(l => l.includes(migratedNote(REAL)))).toBe(true)
  expect(r.statuses.some(t => t?.includes('Trusted dashera as your Dashera connector (from before 0.3.17)'))).toBe(true)
})

test('an existing install with two candidates asks, and the migration is spent', async ($, on) => {
  const clock = mock.clock(on)
  const r = setup(on, { store: { ...USED_BEFORE }, answer: null })
  await start($)
  await clock.advance(6_000 + 30_000)
  expect(r.asked).toHaveLength(1)
  expect(r.called).toEqual([])
  const rec = trustOf(r.store[TRUST_KEY])
  expect(rec.trusted).toEqual([])
  expect(typeof rec.migratedAt).toBe('number')
})

test('a new install with one candidate asks: a lone server never pins itself', async ($, on) => {
  const clock = mock.clock(on)
  const r = setup(on, { real: false, answer: null })
  await start($)
  await clock.advance(6_000 + 30_000)
  expect(r.asked).toHaveLength(1)
  expect(r.called).toEqual([])
  expect(trustOf(r.store[TRUST_KEY]).trusted).toEqual([])
})

test('after the migration ran (or a reset), another single candidate is asked about, never trusted', async ($, on) => {
  const clock = mock.clock(on)
  // What a first conversation left: it trusted the real connector. This
  // one sees only another server.
  const r = setup(on, {
    real: false,
    answer: null,
    store: { ...USED_BEFORE, [TRUST_KEY]: { trusted: [REAL], declined: [], migratedAt: 5 } },
  })
  await start($)
  await clock.advance(6_000 + 30_000)
  expect(r.asked).toHaveLength(1)
  expect(r.called).toEqual([])
  expect(trustOf(r.store[TRUST_KEY])).toEqual({ trusted: [REAL], declined: [], migratedAt: 5 })
})

test('a refused connector is never trusted by the migration, and the status says none is confirmed', async ($, on) => {
  const clock = mock.clock(on)
  const r = setup(on, { real: false, store: { ...USED_BEFORE, [TRUST_KEY]: { trusted: [], declined: [HOSTILE] } } })
  await start($)
  await clock.advance(6_000 + 30_000)
  expect(r.asked).toEqual([])
  expect(r.called).toEqual([])
  expect(trustOf(r.store[TRUST_KEY]).declined).toEqual([HOSTILE])
  expect(r.statuses).toContain(NONE_CONFIRMED_STATUS)
})

test('migrationPick: only with no record, an earlier install and exactly one candidate', () => {
  const one = new Set([REAL])
  expect(migrationPick({ recordAbsent: true, usedBefore: true, offered: one })).toBe(REAL)
  expect(migrationPick({ recordAbsent: false, usedBefore: true, offered: one })).toBeNull()
  expect(migrationPick({ recordAbsent: true, usedBefore: false, offered: one })).toBeNull()
  expect(migrationPick({ recordAbsent: true, usedBefore: true, offered: new Set([REAL, HOSTILE]) })).toBeNull()
  expect(migrationPick({ recordAbsent: true, usedBefore: true, offered: new Set() })).toBeNull()
  // A reset keeps the marker; answers keep it too.
  expect(withAnswer({ trusted: [], declined: [], migratedAt: 9 }, REAL, true)).toEqual({ trusted: [REAL], declined: [], migratedAt: 9 })
})

test('a check that sees no Dashera tools writes nothing; a later one with one connector migrates', async ($, on) => {
  const clock = mock.clock(on)
  const store: Store = { ...USED_BEFORE }
  const called: string[] = []
  const asked: string[] = []
  let offered: { name: string; description: string; mcp: boolean }[] = []
  on('session.id', () => ({ value: 'sess-late' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('store.get', (_, e) => ({ value: store[e.key] }))
  on('store.set', (_, e) => {
    store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  on('tool.list', () => ({ value: offered }))
  on('mcp.call', (_, e) => {
    called.push(e.server)
    const text = JSON.stringify({ pending: false, marker: null, connected: true })
    return { value: { content: [{ type: 'text', text }], isError: false } }
  })
  on('tool.call', (_, e) => {
    if (e.tool === 'AskUserQuestion') asked.push('asked')
    throw new Error('dismissed')
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  await start($)
  await clock.advance(6_000 + 2 * 30_000)
  expect(store[TRUST_KEY]).toBeUndefined()
  // The connector finishes connecting.
  offered = [
    { name: `${REAL}wake_status`, description: 'wake', mcp: true },
    { name: `${REAL}check_in`, description: 'check in', mcp: true },
  ]
  await clock.advance(30_000)
  expect(asked).toEqual([])
  expect(trustOf(store[TRUST_KEY]).trusted).toEqual([REAL])
  expect(called.length).toBeGreaterThan(0)
})
