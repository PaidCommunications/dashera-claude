import { expect, mock, test } from 'claude-code/testing'
import {
  ACTIVITY_LABELS,
  CONTINUITY_MAX_AGE_MS,
  CONVERSATIONS_KEY,
  isSpareFolder,
  POLL_MS,
  resumedFrom,
  topLevelSessionId,
  transcriptSessionIds,
  SPARE_STATUS,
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

test('a slow spare-window scan never overlaps the next tick\'s (Gipity 6811cc2e point 2)', async ($, on) => {
  const clock = mock.clock(on)
  storeOf(on, {})
  mock.env(on, { HOME: '/Users/j' })
  // 40 project folders whose files never answer: each look waits out its
  // 1 s limit, so one scan takes over 40 s, longer than a tick (30 s).
  on('fs.exists', () => new Promise(() => {}))
  const listedAt: number[] = []
  on('fs.list', () => {
    listedAt.push(clock.now())
    return { value: Array.from({ length: 40 }, (_, i) => ({ name: `p${i}`, kind: 'dir' })) }
  })
  on('session.id', () => ({ value: 'spare-conv' }))
  // With 0.3.21's stuck-check replacement: a scan that is slow but does
  // come back is not a stuck check. A spare window never reaches a check,
  // so its turn is counted from when the scan began, not from the last
  // check (there was none).
  const logs: string[] = []
  on('ui.log', (_, e) => {
    logs.push(String((e as { text?: unknown }).text ?? ''))
    return { value: undefined }
  })
  const checks: Check[] = []
  connector(on, checks, () => '/Users/j/.claude-spares/spare-pf5Yaf')
  await $.session.start({ cwd: '/Users/j/.claude-spares/spare-pf5Yaf', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000 + 6 * POLL_MS)
  expect(checks).toHaveLength(0)
  expect(logs.filter(l => /never finished/.test(l))).toHaveLength(0)
  expect(listedAt.length).toBeGreaterThanOrEqual(2)
  // Each scan starts only after the one before it ended (2 s + 40 x 1 s).
  for (let i = 1; i < listedAt.length; i++) expect(listedAt[i]! - listedAt[i - 1]!).toBeGreaterThanOrEqual(40_000)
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
