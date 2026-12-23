import { expect, mock, test } from 'claude-code/testing'
import {
  ACTIVITY_LABELS,
  CONTINUITY_MAX_AGE_MS,
  CONVERSATIONS_KEY,
  isSpareFolder,
  POLL_MS,
  RESUME_LOOKS_MAX,
  resumedFrom,
  topLevelSessionId,
  transcriptSessionIds,
  SCAN_SLOW_MAX,
  scanOrder,
  SPARE_STATUS,
  STUCK_CHECK_MS,
  STUCK_TURN_MS,
  turnIsLive,
  WAITING_MAX_MS,
  WAITING_ACCEPT,
  WAITING_LABEL,
  acceptsWaiting,
} from '../hooks/register'
import { TRUST_SEED, withCheckIn } from './trust'

// 0.3.22 (Dashera task 02d32084, 19 Dec 2026). A conversation reopened
// after a restart came back under a new code nobody named, and the Claude
// app's warm spare process claimed a code of its own with no conversation
// behind it. A permission prompt shows as "Waiting for you".

const TOOL = 'mcp__dashera__wake_status'
const DESC =
  'Yes or no: anything new in Dashera. The plugin sends previousSessionId, activity and activityAt.'

type Check = Record<string, unknown>
type On = Parameters<Parameters<typeof test>[1]>[1]

const transcript = (...ids: string[]) =>
  ids.map(id => JSON.stringify({ type: 'user', sessionId: id, message: { content: 'x' } })).join('\n') + '\n'

function storeOf(on: On, initial: Record<string, unknown>) {
  const store: Record<string, unknown> = { ...TRUST_SEED, ...initial }
  on('store.get', (_, e) => ({ value: store[e.key] }))
  on('store.set', (_, e) => {
    store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  return store
}

function connector(on: On, checks: Check[], cwd: () => string, statuses?: string[], description = DESC) {
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: cwd() }))
  on('tool.list', () => ({ value: withCheckIn([{ name: TOOL, description }]) }))
  on('ui.status', (_, e) => {
    statuses?.push(String((e as { text?: unknown }).text ?? ''))
    return { value: undefined }
  })
  on('tool.call', { tool: TOOL }, (_, e) => {
    checks.push({ ...(e as unknown as Check) })
    const text = JSON.stringify({ pending: false, marker: null, connected: true, session: { code: 'S-2AFF27', name: 'CRM' } })
    return { result: [{ type: 'text', text }], text }
  })
}

function headOf(on: On, text: string) {
  on('process.run', (_, e) => {
    const argv = (e as { argv: string[] }).argv
    const ran = { stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    if (argv[0] === 'head') return { value: { ...ran, exitCode: 0, stdout: text } }
    return { value: { ...ran, exitCode: 1, stdout: '' } }
  })
}

test('a conversation reopened days later still names the id its own transcript continues', () => {
  const now = Date.now()
  const s = { old: { at: now - 3 * 24 * 3600_000 } }
  expect(resumedFrom(s, ['old', 'new'], 'new', now)).toBe('old')
  expect(CONTINUITY_MAX_AGE_MS).toBeGreaterThanOrEqual(30 * 24 * 3600_000)
  expect(resumedFrom(s, ['old', 'new'], 'new', now - 3 * 24 * 3600_000 + CONTINUITY_MAX_AGE_MS + 1)).toBeNull()
})

test('a plugin that loads after the engine\'s SessionStart still carries the old session over', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, { [CONVERSATIONS_KEY]: { 'conv-old': { at: Date.now() - 2 * 24 * 3600_000 } } })
  mock.env(on, { HOME: '/Users/j' })
  on('fs.exists', () => ({ value: true }))
  on('session.id', () => ({ value: 'conv-restarted' }))
  headOf(on, transcript('conv-old', 'conv-old', 'conv-restarted'))
  const checks: Check[] = []
  connector(on, checks, () => '/Users/j/crm')
  // No classic.SessionStart reaches this copy: it loaded after it.
  await $.session.start({ cwd: '/Users/j/crm', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000)
  expect(checks[0]?.['sessionId']).toBe('conv-restarted')
  expect(checks[0]?.['previousSessionId']).toBe('conv-old')
})

test('a fork heard at SessionStart carries nothing over, even with its transcript found', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, { [CONVERSATIONS_KEY]: { 'conv-old': { at: Date.now() - 60_000 } } })
  mock.env(on, { HOME: '/Users/j' })
  on('fs.exists', () => ({ value: true }))
  on('session.id', () => ({ value: 'conv-fork' }))
  on('classic.SessionStart', () => ({}))
  headOf(on, transcript('conv-old', 'conv-fork'))
  const checks: Check[] = []
  connector(on, checks, () => '/Users/j/crm')
  await $.classic.SessionStart({ source: 'fork', transcript_path: '/t/conv-fork.jsonl' } as never)
  await $.session.start({ cwd: '/Users/j/crm', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + POLL_MS)
  expect(checks.length).toBeGreaterThanOrEqual(1)
  for (const c of checks) expect(c['previousSessionId']).toBeUndefined()
})

// What the connector answers once a check has connected, with ids it can change.
function forkable(on: On, checks: Check[], connects: () => boolean = () => true) {
  let id = 'conv-parent'
  on('session.id', () => ({ value: id }))
  on('classic.SessionStart', () => ({}))
  on('fs.exists', () => ({ value: false }))
  on('fs.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/Users/j/crm' }))
  on('tool.list', () => ({ value: withCheckIn([{ name: TOOL, description: DESC }]) }))
  on('ui.status', () => ({ value: undefined }))
  on('tool.call', { tool: TOOL }, (_, e) => {
    checks.push({ ...(e as unknown as Check) })
    const text = JSON.stringify(
      connects()
        ? { pending: false, marker: null, connected: true, session: { code: 'S-2AFF27', name: 'CRM' } }
        : { pending: false, marker: null, connected: false },
    )
    return { result: [{ type: 'text', text }], text }
  })
  return { to: (next: string) => (id = next) }
}
const sentFrom = (checks: Check[], id: string) =>
  checks.filter(c => (c['input'] as Check | undefined)?.['sessionId'] === id || c['sessionId'] === id)
const previousOf = (c: Check) => ((c['input'] as Check | undefined) ?? c)['previousSessionId']

test('a fork heard while connected never names its parent (Gipity 318455a0 point 1)', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  stateOf(on)
  mock.env(on, { HOME: '/Users/j' })
  const checks: Check[] = []
  const session = forkable(on, checks)
  await $.session.start({ cwd: '/Users/j/crm', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + POLL_MS)
  // Connected as the parent.
  expect(sentFrom(checks, 'conv-parent').length).toBeGreaterThanOrEqual(1)
  // The fork is heard, then the process goes on under the fork's id.
  await $.classic.SessionStart({ source: 'fork', session_id: 'conv-forked' } as never)
  session.to('conv-forked')
  await clock.advance(3 * POLL_MS)
  const forked = sentFrom(checks, 'conv-forked')
  expect(forked.length).toBeGreaterThanOrEqual(1)
  for (const c of forked) expect(previousOf(c)).toBeUndefined()
})

test('the id changing before the fork is heard: what was pending for the parent is dropped (Gipity 318455a0 point 1)', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  stateOf(on)
  mock.env(on, { HOME: '/Users/j' })
  const checks: Check[] = []
  // Dashera stops connecting once the id has changed, so the id to carry
  // over stays pending, as it does until a check connects.
  let connects = true
  const session = forkable(on, checks, () => connects)
  await $.session.start({ cwd: '/Users/j/crm', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + POLL_MS)
  connects = false
  session.to('conv-forked')
  await clock.advance(2 * POLL_MS)
  // Not yet known to be a fork: it reads as the same conversation going on.
  const early = sentFrom(checks, 'conv-forked')
  expect(early.length).toBeGreaterThanOrEqual(1)
  expect(previousOf(early[0]!)).toBe('conv-parent')
  await $.classic.SessionStart({ source: 'fork', session_id: 'conv-forked' } as never)
  const heardAt = checks.length
  await clock.advance(3 * POLL_MS)
  const after = checks.slice(heardAt)
  expect(after.length).toBeGreaterThanOrEqual(1)
  for (const c of after) expect(previousOf(c)).toBeUndefined()
})

test('a fork event that names no id, with no change of id, does not stop a later resume carrying its session over', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  stateOf(on)
  mock.env(on, { HOME: '/Users/j' })
  const checks: Check[] = []
  const session = forkable(on, checks)
  await $.session.start({ cwd: '/Users/j/crm', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + POLL_MS)
  await $.classic.SessionStart({ source: 'fork', session_id: '' } as never)
  await clock.advance(2 * POLL_MS)
  await $.classic.SessionStart({ source: 'resume', session_id: 'conv-resumed' } as never)
  session.to('conv-resumed')
  await clock.advance(2 * POLL_MS)
  const resumed = sentFrom(checks, 'conv-resumed')
  expect(resumed.length).toBeGreaterThanOrEqual(1)
  expect(previousOf(resumed[0]!)).toBe('conv-parent')
})

test('a fork whose event names no id: the next id is the fork, and names no parent', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  stateOf(on)
  mock.env(on, { HOME: '/Users/j' })
  const checks: Check[] = []
  const session = forkable(on, checks)
  await $.session.start({ cwd: '/Users/j/crm', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + POLL_MS)
  // (The test engine fills in an id of its own unless one is given.)
  await $.classic.SessionStart({ source: 'fork', session_id: '' } as never)
  session.to('conv-forked')
  await clock.advance(3 * POLL_MS)
  const forked = sentFrom(checks, 'conv-forked')
  expect(forked.length).toBeGreaterThanOrEqual(1)
  for (const c of forked) expect(previousOf(c)).toBeUndefined()
})

test('a resume in the same process still names the id it continues, also after an earlier fork (Gipity 318455a0 point 1)', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  stateOf(on)
  mock.env(on, { HOME: '/Users/j' })
  const checks: Check[] = []
  const session = forkable(on, checks)
  await $.session.start({ cwd: '/Users/j/crm', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + POLL_MS)
  // Plain resume: the same conversation goes on under a new id.
  await $.classic.SessionStart({ source: 'resume', session_id: 'conv-resumed' } as never)
  session.to('conv-resumed')
  await clock.advance(2 * POLL_MS)
  const resumed = sentFrom(checks, 'conv-resumed')
  expect(resumed.length).toBeGreaterThanOrEqual(1)
  expect(previousOf(resumed[0]!)).toBe('conv-parent')
  // A fork, then a resume of that fork under yet another id: the resume
  // carries the fork's session over, and the fork's mark does not stop it.
  await $.classic.SessionStart({ source: 'fork', session_id: 'conv-forked' } as never)
  session.to('conv-forked')
  await clock.advance(2 * POLL_MS)
  for (const c of sentFrom(checks, 'conv-forked')) expect(previousOf(c)).toBeUndefined()
  await $.classic.SessionStart({ source: 'resume', session_id: 'conv-later' } as never)
  session.to('conv-later')
  await clock.advance(2 * POLL_MS)
  const later = sentFrom(checks, 'conv-later')
  expect(later.length).toBeGreaterThanOrEqual(1)
  expect(previousOf(later[0]!)).toBe('conv-forked')
})

// A session-scoped state (both keys), as the engine keeps it across reloads.
function stateOf(on: On, initial: Record<string, unknown> = {}) {
  const cells: Record<string, { value: unknown; version: number }> = {}
  for (const [k, v] of Object.entries(initial)) cells[k] = { value: v, version: 1 }
  on('state.get', (_, e) => {
    const c = cells[(e as { key: string }).key]
    return { value: { value: c?.value, version: c?.version ?? 0 } }
  })
  on('state.set', (_, e) => {
    const w = e as unknown as { key: string; value: unknown; ifVersion?: number }
    const c = (cells[w.key] ??= { value: undefined, version: 0 })
    if (w.ifVersion !== undefined && w.ifVersion !== c.version) return { value: { isSet: false as const, version: c.version } }
    c.value = JSON.parse(JSON.stringify(w.value))
    c.version += 1
    return { value: { isSet: true as const, version: c.version } }
  })
  return cells
}

test('a fork heard at SessionStart is kept in the session\'s state (Gipity 6811cc2e point 4)', async ($, on) => {
  storeOf(on, {})
  const cells = stateOf(on)
  on('classic.SessionStart', () => ({}))
  await $.classic.SessionStart({ source: 'fork', session_id: 'conv-fork' } as never)
  expect(cells['newConversation']?.value).toMatchObject({ sessionId: 'conv-fork' })
})

test('after a reload, a fork carries nothing over though no SessionStart is heard again (Gipity 6811cc2e point 4)', async ($, on) => {
  const clock = mock.clock(on)
  // The parent's copied history, and the parent checked in a minute ago.
  storeOf(on, { [CONVERSATIONS_KEY]: { 'conv-old': { at: Date.now() - 60_000 } } })
  // What the copy before the reload wrote when it heard the fork.
  stateOf(on, { newConversation: { sessionId: 'conv-fork', at: Date.now() - 120_000 } })
  mock.env(on, { HOME: '/Users/j' })
  on('fs.exists', () => ({ value: true }))
  on('session.id', () => ({ value: 'conv-fork' }))
  headOf(on, transcript('conv-old', 'conv-old', 'conv-fork'))
  const checks: Check[] = []
  connector(on, checks, () => '/Users/j/crm')
  await $.session.start({ cwd: '/Users/j/crm', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + POLL_MS)
  expect(checks.length).toBeGreaterThanOrEqual(1)
  for (const c of checks) expect(c['previousSessionId']).toBeUndefined()
})

test('a fork mark for another conversation doesn\'t stop a resume carrying its session over', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, { [CONVERSATIONS_KEY]: { 'conv-old': { at: Date.now() - 2 * 24 * 3600_000 } } })
  stateOf(on, { newConversation: { sessionId: 'someone-else', at: Date.now() - 120_000 } })
  mock.env(on, { HOME: '/Users/j' })
  on('fs.exists', () => ({ value: true }))
  on('session.id', () => ({ value: 'conv-restarted' }))
  headOf(on, transcript('conv-old', 'conv-restarted'))
  const checks: Check[] = []
  connector(on, checks, () => '/Users/j/crm')
  await $.session.start({ cwd: '/Users/j/crm', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000)
  expect(checks[0]?.['previousSessionId']).toBe('conv-old')
})

test('only a record\'s own top-level sessionId counts, never one nested in a tool\'s input (Gipity 6811cc2e point 3)', () => {
  const own = JSON.stringify({ type: 'user', sessionId: 'new-id', message: { content: 'x' } })
  // The current conversation calling a tool with someone else's id.
  const synthetic = JSON.stringify({
    type: 'assistant',
    sessionId: 'new-id',
    message: { content: [{ type: 'tool_use', input: { sessionId: 'unrelated-id' } }] },
  })
  const toolOnly = JSON.stringify({ type: 'assistant', message: { content: [{ input: { sessionId: 'unrelated-id' } }] } })
  expect(transcriptSessionIds([own, synthetic, toolOnly].join('\n'))).toEqual(['new-id'])
  expect(topLevelSessionId(toolOnly)).toBe(null)
  // An earlier id written by the earlier records is still found.
  const old = JSON.stringify({ type: 'user', sessionId: 'old-id', message: { content: 'y' } })
  expect(transcriptSessionIds([old, synthetic].join('\n'))).toEqual(['old-id', 'new-id'])
  // A record cut off by the head's byte limit still gives the id before the cut.
  const cut = JSON.stringify({ type: 'user', sessionId: 'old-id', message: { content: 'z'.repeat(500) } }).slice(0, 200)
  expect(topLevelSessionId(cut)).toBe('old-id')
  // A string value that happens to read "sessionId" is not a key.
  expect(topLevelSessionId(JSON.stringify({ note: 'sessionId', sessionId: 'a' }))).toBe('a')
  expect(topLevelSessionId(JSON.stringify({ tags: ['sessionId'], x: { sessionId: 'b' } }))).toBe(null)
})

test('spare folders: the Claude app\'s spare-XXXXXX only', () => {
  expect(isSpareFolder('/Users/j/.claude-spares/spare-pf5Yaf')).toBe(true)
  expect(isSpareFolder('spare-Z4zU65/')).toBe(true)
  expect(isSpareFolder('/Users/j/spare parts')).toBe(false)
  expect(isSpareFolder('/Users/j/Humboldt Gardens Operations')).toBe(false)
  expect(isSpareFolder(null)).toBe(false)
})

test('a spare process checks nothing and claims no code until its conversation shows itself', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  mock.env(on, { HOME: '/Users/j' })
  let hasTranscript = false
  on('fs.exists', () => ({ value: hasTranscript }))
  on('fs.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'spare-conv' }))
  const statuses: string[] = []
  const checks: Check[] = []
  connector(on, checks, () => '/Users/j/.claude-spares/spare-pf5Yaf', statuses)
  await $.session.start({ cwd: '/Users/j/.claude-spares/spare-pf5Yaf', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + 3 * POLL_MS)
  expect(checks).toHaveLength(0)
  expect(statuses).toContain(SPARE_STATUS)
  // The spare now serves a conversation: its transcript appears.
  hasTranscript = true
  await clock.advance(POLL_MS)
  expect(checks.length).toBeGreaterThanOrEqual(1)
})

// A spare window over project folders whose files never answer: each look
// waits out its 1 s limit. What was asked, and when, with the folder lists.
function slowFolders(on: On, clock: { now(): number }, count: number) {
  const pad = (i: number) => `p${String(i).padStart(3, '0')}`
  const asked: { at: number; name: string }[] = []
  const listedAt: number[] = []
  on('fs.exists', (_, e) => {
    const m = /\/projects\/(p\d+)\//.exec((e as { path: string }).path)
    if (m) asked.push({ at: clock.now(), name: m[1]! })
    return new Promise(() => {})
  })
  on('fs.list', () => {
    listedAt.push(clock.now())
    return { value: Array.from({ length: count }, (_, i) => ({ name: pad(i), kind: 'dir' })) }
  })
  return { asked, listedAt, pad }
}
function logsOf(on: On) {
  const logs: string[] = []
  on('ui.log', (_, e) => {
    logs.push(String((e as { text?: unknown }).text ?? ''))
    return { value: undefined }
  })
  return logs
}

test('a slow spare-window scan never overlaps the next tick\'s (Gipity 6811cc2e point 2)', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  mock.env(on, { HOME: '/Users/j' })
  // 40 folders, a second each: more than a tick (30 s) to get through.
  const { asked, listedAt, pad } = slowFolders(on, clock, 40)
  on('session.id', () => ({ value: 'spare-conv' }))
  // With 0.3.21's stuck-check replacement: a scan that is slow but does
  // come back is not a stuck check.
  const logs = logsOf(on)
  const checks: Check[] = []
  connector(on, checks, () => '/Users/j/.claude-spares/spare-pf5Yaf')
  await $.session.start({ cwd: '/Users/j/.claude-spares/spare-pf5Yaf', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + 6 * POLL_MS)
  expect(checks).toHaveLength(0)
  expect(logs.filter(l => /never finished/.test(l))).toHaveLength(0)
  expect(listedAt.length).toBeGreaterThanOrEqual(3)
  // One folder at a time: each is asked only once the one before it has
  // waited out its second, across looks too.
  for (let i = 1; i < asked.length; i++) expect(asked[i]!.at - asked[i - 1]!.at).toBeGreaterThanOrEqual(1_000)
  // Each look is short, and the next goes on where it stopped: the folders
  // come in order, round and round, none skipped and none begun again early.
  expect(asked.length).toBeGreaterThan(40)
  asked.forEach((a, i) => expect(a.name).toBe(pad(i % 40)))
  listedAt.forEach((at, i) => {
    const until = listedAt[i + 1] ?? Number.POSITIVE_INFINITY
    expect(asked.filter(a => a.at >= at && a.at < until).length).toBeLessThanOrEqual(SCAN_SLOW_MAX)
  })
})

test('150 folders that never answer are all reached, past the stuck-check limit, and no look is replaced (Gipity 318455a0 point 3)', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  mock.env(on, { HOME: '/Users/j' })
  const { asked, listedAt, pad } = slowFolders(on, clock, 150)
  on('session.id', () => ({ value: 'spare-conv' }))
  const logs = logsOf(on)
  const checks: Check[] = []
  connector(on, checks, () => '/Users/j/.claude-spares/spare-pf5Yaf')
  await $.session.start({ cwd: '/Users/j/.claude-spares/spare-pf5Yaf', surface: 'desktop', isInteractive: true })
  // Well past STUCK_CHECK_MS (95 s): ten ticks of 15 folders reach the last.
  expect(12 * POLL_MS).toBeGreaterThan(3 * STUCK_CHECK_MS)
  await clock.advance(6_000 + 12 * POLL_MS)
  expect(checks).toHaveLength(0)
  expect(logs.filter(l => /never finished/.test(l))).toHaveLength(0)
  const seen = new Set(asked.map(a => a.name))
  expect(seen.has(pad(149))).toBe(true)
  expect(seen.size).toBe(150)
  // In order, each folder once before any is asked again.
  asked.forEach((a, i) => expect(a.name).toBe(pad(i % 150)))
  // Never two looks going through the folders together.
  for (let i = 1; i < asked.length; i++) expect(asked[i]!.at - asked[i - 1]!.at).toBeGreaterThanOrEqual(1_000)
  expect(listedAt.length).toBeGreaterThanOrEqual(10)
})

test('the look goes on after the folder last looked in, and round to it again', () => {
  expect(scanOrder(['a', 'b', 'c'], null)).toEqual(['a', 'b', 'c'])
  expect(scanOrder(['a', 'b', 'c'], 'a')).toEqual(['b', 'c', 'a'])
  expect(scanOrder(['a', 'b', 'c'], 'c')).toEqual(['a', 'b', 'c'])
  // The folder last looked in is gone: go on from where it would stand.
  expect(scanOrder(['a', 'c', 'd'], 'b')).toEqual(['c', 'd', 'a'])
  expect(scanOrder([], 'b')).toEqual([])
  // 15 looks of a second each, with the rest of a check's start-up, stay far
  // below the limit at which a check is replaced as stuck.
  expect(SCAN_SLOW_MAX * 1_000 + 30_000).toBeLessThan(STUCK_CHECK_MS)
})

// A restart whose transcript is not where its folder's name says: 16 project
// folders, the first `slowOnes` of which never answer, the next one holding it.
async function restartedAmongSlowFolders(
  $: Parameters<Parameters<typeof test>[1]>[0],
  on: On,
  slowOnes: number,
  holds: number | null,
) {
  const clock = mock.clock(on)
  storeOf(on, { [CONVERSATIONS_KEY]: { 'conv-old': { at: Date.now() - 60_000 } } })
  mock.env(on, { HOME: '/Users/j' })
  const pad = (i: number) => `p${String(i).padStart(3, '0')}`
  const asked: string[] = []
  on('fs.exists', (_, e) => {
    const m = /\/projects\/p(\d+)\//.exec((e as { path: string }).path)
    if (!m) return { value: false }
    const n = Number(m[1])
    asked.push(pad(n))
    if (n === holds) return { value: true }
    return n < slowOnes ? new Promise(() => {}) : { value: false }
  })
  const count = holds === null ? slowOnes : 16
  on('fs.list', () => ({ value: Array.from({ length: count }, (_, i) => ({ name: pad(i), kind: 'dir' })) }))
  on('session.id', () => ({ value: 'conv-restarted' }))
  headOf(on, transcript('conv-old', 'conv-restarted'))
  // The checks, and when each went out.
  const at: number[] = []
  class Timed extends Array<Check> {
    override push(...c: Check[]) {
      at.push(clock.now())
      return super.push(...c)
    }
  }
  const checks: Check[] = new Timed()
  connector(on, checks, () => '/Users/j/crm')
  const startedAt = clock.now()
  await $.session.start({ cwd: '/Users/j/crm', surface: 'desktop', isInteractive: true })
  return { clock, asked, checks, at, startedAt, pad }
}

test('a restart whose transcript is past the look\'s allowance still names the session it continues, on its first check (Gipity b0b68d61)', async ($, on) => {
  // 15 folders give no answer, the 16th holds the transcript: the first
  // look stops short of it. No check goes out until the next look finds it.
  const r = await restartedAmongSlowFolders($, on, 15, 15)
  await r.clock.advance(6_000 + 3 * POLL_MS)
  expect(r.asked).toContain(r.pad(15))
  expect(r.checks.length).toBeGreaterThanOrEqual(1)
  expect(previousOf(r.checks[0]!)).toBe('conv-old')
  // Found once, then used: the folders are not gone through again.
  const again = r.asked.length
  await r.clock.advance(4 * POLL_MS)
  expect(r.asked.length).toBe(again)
})

test('the same with the transcript one folder earlier, inside the allowance', async ($, on) => {
  const r = await restartedAmongSlowFolders($, on, 14, 14)
  await r.clock.advance(6_000 + 3 * POLL_MS)
  expect(r.checks.length).toBeGreaterThanOrEqual(1)
  expect(previousOf(r.checks[0]!)).toBe('conv-old')
})

test('folders that never answer hold the first check at most RESUME_LOOKS_MAX times; then it goes out, naming no earlier session', async ($, on) => {
  const r = await restartedAmongSlowFolders($, on, 150, null)
  await r.clock.advance(6_000 + (RESUME_LOOKS_MAX + 4) * POLL_MS)
  expect(r.checks.length).toBeGreaterThanOrEqual(1)
  expect(previousOf(r.checks[0]!)).toBeUndefined()
  const waited = r.at[0]! - r.startedAt
  // Held for the looks, and no longer.
  expect(waited).toBeGreaterThanOrEqual(RESUME_LOOKS_MAX * POLL_MS)
  expect(waited).toBeLessThanOrEqual(6_000 + (RESUME_LOOKS_MAX + 1) * POLL_MS + SCAN_SLOW_MAX * 1_000)
  // Each look went on from where the last stopped.
  r.asked.slice(0, RESUME_LOOKS_MAX * SCAN_SLOW_MAX).forEach((name, i) => expect(name).toBe(r.pad(i)))
})

test('a spare window that found its conversation does not look for it again (Gipity b0b68d61)', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  mock.env(on, { HOME: '/Users/j' })
  let looks = 0
  on('fs.exists', () => {
    looks += 1
    return { value: true }
  })
  on('fs.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'spare-conv' }))
  const checks: Check[] = []
  connector(on, checks, () => '/Users/j/.claude-spares/spare-pf5Yaf')
  await $.session.start({ cwd: '/Users/j/.claude-spares/spare-pf5Yaf', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + POLL_MS)
  expect(checks.length).toBeGreaterThanOrEqual(1)
  const after = looks
  expect(after).toBeGreaterThanOrEqual(1)
  await clock.advance(4 * POLL_MS)
  expect(looks).toBe(after)
})

test('a spare window whose folder is never answered is known from the start-up event, and checks nothing (Gipity 318455a0 point 2)', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  mock.env(on, { HOME: '/Users/j' })
  on('fs.exists', () => ({ value: false }))
  on('fs.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'spare-conv' }))
  const statuses: string[] = []
  const checks: Check[] = []
  // session.cwd never answers at all.
  connector(on, checks, () => new Promise(() => {}) as never, statuses)
  await $.session.start({ cwd: '/spare-Z4zU65', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + 4 * POLL_MS)
  expect(checks).toHaveLength(0)
  expect(statuses).toContain(SPARE_STATUS)
})

test('the start-up folder is used only until the session answers, and is never sent whole (Gipity 318455a0 point 2)', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  mock.env(on, { HOME: '/Users/j' })
  on('fs.exists', () => ({ value: false }))
  on('fs.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'conv-1' }))
  const checks: Check[] = []
  // The event names a spare folder; the session's own answer is a project.
  connector(on, checks, () => '/Users/j/private-path/crm')
  await $.session.start({ cwd: '/Users/j/.claude-spares/spare-pf5Yaf', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + 2 * POLL_MS)
  expect(checks.length).toBeGreaterThanOrEqual(1)
  for (const c of checks) {
    const sent = JSON.stringify(c)
    expect(sent).not.toContain('private-path')
    expect(sent).not.toContain('.claude-spares')
    expect(sent).not.toContain('spare-pf5Yaf')
  }
})

test('a prompt in a spare-folder window counts as a conversation', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  mock.env(on, { HOME: '/Users/j' })
  on('fs.exists', () => ({ value: false }))
  on('fs.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'spare-conv' }))
  on('classic.UserPromptSubmit', () => ({}))
  const checks: Check[] = []
  connector(on, checks, () => '/Users/j/.claude-spares/spare-pf5Yaf')
  await $.session.start({ cwd: '/Users/j/.claude-spares/spare-pf5Yaf', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + POLL_MS)
  expect(checks).toHaveLength(0)
  await $.classic.UserPromptSubmit({ prompt: 'hello' } as never)
  await clock.advance(POLL_MS)
  expect(checks.length).toBeGreaterThanOrEqual(1)
})

test('the waiting label is one of the fixed labels', () => {
  expect(ACTIVITY_LABELS).toContain(WAITING_LABEL)
  expect(WAITING_LABEL).toBe('Waiting for you')
})

const WTOOL = 'mcp__618e79f2-adbe-49a0-a83c-37cbf0b55c46__wake_status'
async function liveTurn(
  $: Parameters<Parameters<typeof test>[1]>[0],
  on: On,
  description: string,
  // What the mock Dashera's answers list under `accepts`; undefined leaves
  // the field out, as a Dashera from before it does. A function is asked on
  // every answer, so a test can change what is listed part way through.
  accepts?: unknown | (() => unknown),
) {
  const clock = mock.clock(on)
  const calls: Check[] = []
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess-waiting' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('tool.list', () => ({ value: withCheckIn([{ name: WTOOL, description, mcp: true }]) }))
  storeOf(on, {})
  on('tool.call', (_, e) => {
    if (e.tool === WTOOL) {
      calls.push({ ...(e as unknown as Check) })
      const listed = typeof accepts === 'function' ? (accepts as () => unknown)() : accepts
      const text = JSON.stringify({
        pending: false,
        marker: null,
        session: { code: 'S-C0721A', name: null },
        pollSeconds: 15,
        ...(listed === undefined ? {} : { accepts: listed }),
      })
      return { result: [{ type: 'text', text }], text }
    }
    return { result: [{ type: 'text', text: 'ok' }], text: 'ok' }
  })
  on('ui.status', () => ({ value: undefined }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.state', (_, e) => ({ status: e.status }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000)
  return { clock, calls }
}

// The tool's description never names the label: what the plugin sends is
// decided by the answer's `accepts` alone (Lead 06eb7794).
const WDESC =
  'Dashera wake. Each copy sends instance. The plugin reports turnStartedAt, deliveredMarker, activity and activityAt.'
const TAKES = [WAITING_ACCEPT]

test('a permission prompt during a turn shows as "Waiting for you", and the turn going on replaces it', async ($, on) => {
  const { clock, calls } = await liveTurn($, on, WDESC, TAKES)
  await $.turn.start({ text: 'q', turnId: 'w1' })
  await $.tool.call({ tool: 'Bash', command: 'make', description: 'build' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await clock.advance(POLL_MS)
  expect(calls.at(-1)!.activity).toBe('Waiting for you')
  // Still waiting a while later: the label's time is the check's, so it
  // never goes stale in Dashera while the prompt waits.
  const first = String(calls.at(-1)!.activityAt)
  await clock.advance(3 * POLL_MS)
  expect(calls.at(-1)!.activity).toBe('Waiting for you')
  expect(Date.parse(String(calls.at(-1)!.activityAt))).toBeGreaterThan(Date.parse(first))
  // Answered: the turn runs on.
  await $.session.state({ status: 'busy' })
  await clock.advance(POLL_MS)
  expect(calls.at(-1)!.activity).toBe('Working')
  // Nothing of the prompt itself is ever sent.
  for (const c of calls) expect(JSON.stringify(c)).not.toContain('permission prompt')
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'w1', reason: 'answer' })
})

test('a prompt opened just before the 30-minute mark stays "Waiting for you" until it is answered (Gipity 6811cc2e point 5)', async ($, on) => {
  const { clock, calls } = await liveTurn($, on, WDESC, TAKES)
  await $.turn.start({ text: 'q', turnId: 'w2' })
  const startedAt = String(calls.at(-1)?.turnStartedAt ?? '')
  // A busy turn: a tool call every 4 minutes, up to just before 30 minutes.
  for (let m = 4; m < 30; m += 4) {
    await clock.advance(4 * 60_000)
    await $.tool.call({ tool: 'Bash', command: 'make', description: 'build' })
  }
  await clock.advance(STUCK_TURN_MS - 28 * 60_000 - 30_000)
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  // 45 minutes into the turn, still waiting on its person.
  await clock.advance(15 * 60_000)
  const last = calls.at(-1)!
  expect(last.activity).toBe('Waiting for you')
  expect(last.turnStartedAt).not.toBe('none')
  if (startedAt) expect(last.turnStartedAt).toBe(startedAt)
  // Answered and finished: the wait ends with it.
  await $.session.state({ status: 'busy' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'w2', reason: 'answer' })
  await clock.advance(POLL_MS)
  expect(calls.at(-1)!.activity).toBeUndefined()
})

test('a wait counts as a running turn for WAITING_MAX_MS from when it began, whatever the turn\'s age', () => {
  const since = 0
  const began = 29 * 60_000
  // Past the stuck-turn limit and idle for 5 minutes, but waiting: running.
  expect(turnIsLive(true, since, began, began + 20 * 60_000, null, began)).toBe(true)
  expect(turnIsLive(true, since, began, began + WAITING_MAX_MS - 1, null, began)).toBe(true)
  expect(turnIsLive(true, since, began, began + WAITING_MAX_MS, null, began)).toBe(false)
  // No wait, the same turn: over.
  expect(turnIsLive(true, since, began, began + 20 * 60_000, null, null)).toBe(false)
  // A closed turn never counts.
  expect(turnIsLive(false, since, began, began + 60_000, null, began)).toBe(false)
})

test('a Dashera whose answers do not list the waiting label never gets it, whatever its description says', async ($, on) => {
  // The description names the label, in the very words an earlier head of this branch matched on.
  // The answer has no `accepts`, as every Dashera before the field: nothing
  // is sent. A description is never what decides (Lead 06eb7794).
  const { clock, calls } = await liveTurn(
    $,
    on,
    'Dashera wake. Each copy sends instance. The plugin reports turnStartedAt, deliveredMarker, activity and activityAt: "Working", "Waiting for you".',
  )
  await $.turn.start({ text: 'q', turnId: 'w2' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await clock.advance(3 * POLL_MS)
  expect(calls.length).toBeGreaterThanOrEqual(1)
  for (const c of calls) expect(c.activity).not.toBe('Waiting for you')
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'w2', reason: 'answer' })
})

test('the label follows the answers: sent after an answer lists it, not sent again once an answer stops listing it', async ($, on) => {
  let listed: unknown = undefined
  const { clock, calls } = await liveTurn($, on, WDESC, () => listed)
  await $.turn.start({ text: 'q', turnId: 'w3' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await clock.advance(2 * POLL_MS)
  for (const c of calls) expect(c.activity).not.toBe('Waiting for you')
  // The server starts listing it (a release went live): the check after
  // the first such answer carries the label.
  listed = [WAITING_ACCEPT, 'something_newer']
  await clock.advance(2 * POLL_MS)
  expect(calls.at(-1)!.activity).toBe('Waiting for you')
  // It stops (a roll back): the check after that answer does not.
  listed = []
  const before = calls.length
  await clock.advance(2 * POLL_MS)
  expect(calls.length).toBeGreaterThan(before)
  expect(calls.at(-1)!.activity).not.toBe('Waiting for you')
  await $.session.state({ status: 'busy' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'w3', reason: 'answer' })
})

test('only a list that has the exact token counts as taking the label', () => {
  expect(acceptsWaiting({ accepts: ['waiting_for_you'] })).toBe(true)
  expect(acceptsWaiting({ accepts: ['other', 'waiting_for_you'] })).toBe(true)
  for (const accepts of [undefined, null, [], ['Waiting for you'], ['waiting'], 'waiting_for_you', { waiting_for_you: true }, true, [['waiting_for_you']]])
    expect(acceptsWaiting({ accepts })).toBe(false)
  expect(acceptsWaiting(null)).toBe(false)
  expect(acceptsWaiting(undefined)).toBe(false)
  expect(acceptsWaiting({})).toBe(false)
})
