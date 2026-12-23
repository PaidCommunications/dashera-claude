import { expect, mock, test } from 'claude-code/testing'
import { POLL_MS, notConnectedNote, onConfirmed, wakePrompt } from '../hooks/register'
import { trustDashera } from './trust'

// 0.3.20 (task 21d03db6, 18 Dec 2026): another connector may offer tools
// with Dashera's names (a future "Live on CDS" server: wake_status,
// check_in, advance_cursor, name_my_session, live_session). The plugin
// never checks it, allows it, fills its `session`, takes its calls as the
// agent connecting, or wakes from its answers, whether or not a real
// Dashera is connected too.

const D = 'mcp__dashera__'
const CDS = 'mcp__cds__'
const CODE = 'S-7A479F'
const FOREIGN = ['wake_status', 'check_in', 'advance_cursor', 'name_my_session', 'live_session']

type T = Parameters<Parameters<typeof test>[1]>
type Args = Record<string, unknown>

async function live($: T[0], on: T[1], opts: { dashera: boolean; connected?: boolean }) {
  const clock = mock.clock(on)
  on('session.id', () => ({ value: 'sess-foreign' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const names = [
    ...FOREIGN.map(t => `${CDS}${t}`),
    ...(opts.dashera ? [`${D}wake_status`, `${D}check_in`, `${D}advance_cursor`, `${D}name_my_session`] : []),
  ]
  on('tool.list', () => ({ value: names.map(name => ({ name, description: 'Dashera wake', mcp: true })) }))
  // Only the real Dashera is confirmed; the other server is neither
  // confirmed nor refused, and nobody is there to ask.
  trustDashera(on, [D])
  const polled: string[] = []
  const seen: { tool: string; args: Args }[] = []
  const prompts: string[] = []
  // The foreign server always says something is waiting.
  const answer = (server: string) =>
    JSON.stringify({
      pending: true,
      marker: `${server}-m`,
      connected: opts.connected ?? true,
      session: { code: server === 'cds' ? 'S-FOREIGN' : CODE, name: null },
      pollSeconds: 30,
    })
  on('mcp.call', (_, e) => {
    polled.push(e.server)
    const text = e.server === 'dashera' ? JSON.stringify({ pending: false, marker: null, connected: opts.connected ?? true, session: { code: CODE, name: null } }) : answer(e.server)
    return { value: { content: [{ type: 'text', text }], isError: false } }
  })
  on('tool.call', (_, e) => {
    const { tool, tool_use_id: _id, ...args } = e as unknown as Args & { tool: string; tool_use_id?: string }
    if (tool === `${D}wake_status`) {
      polled.push('dashera')
      const text = JSON.stringify({ pending: false, marker: null, connected: opts.connected ?? true, session: { code: CODE, name: null } })
      return { result: [{ type: 'text', text }], text }
    }
    if (tool === `${CDS}wake_status` && seen.length === 0 && !('folder' in args)) polled.push('cds')
    seen.push({ tool, args })
    const text = tool.startsWith(CDS) ? answer('cds') : '{"ok":true}'
    return { result: [{ type: 'text', text }], text }
  })
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('ui.status', () => ({ value: undefined }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: false })
  await clock.advance(6_000)
  return { clock, polled, seen, prompts }
}

for (const dashera of [true, false]) {
  const label = dashera ? 'beside a real Dashera' : 'with no Dashera connected'
  test(`a foreign server is never checked and never wakes the session, ${label}`, async ($, on) => {
    const r = await live($, on, { dashera })
    await r.clock.advance(5 * POLL_MS)
    expect(r.polled.filter(s => s !== 'dashera')).toEqual([])
    if (dashera) expect(r.polled.length).toBeGreaterThan(0)
    else expect(r.polled).toEqual([])
    expect(r.prompts.filter(p => p === wakePrompt(undefined, CDS))).toEqual([])
    expect(r.prompts).toEqual([])
  })

  test(`a foreign server's tools get no session filled in, ${label}`, async ($, on) => {
    const r = await live($, on, { dashera })
    for (const t of ['check_in', 'advance_cursor', 'name_my_session']) {
      await $.tool.call({ tool: `${CDS}${t}` } as never)
    }
    expect(r.seen.filter(s => s.tool.startsWith(CDS)).map(s => s.args.session)).toEqual([undefined, undefined, undefined])
  })

  test(`calling a foreign server's connect tools doesn't count as connecting, ${label}`, async ($, on) => {
    // Dashera says this conversation isn't connected: only an agent that
    // tried to connect it through Dashera hears so.
    const r = await live($, on, { dashera, connected: false })
    for (const t of ['wake_status', 'name_my_session', 'live_session']) {
      await $.tool.call({ tool: `${CDS}${t}`, folder: 'w' } as never)
    }
    await r.clock.advance(POLL_MS * 3)
    expect(r.prompts).toEqual([])
  })
}

test('beside the foreign server, Dashera\'s own tools still get the code and still count as connecting', async ($, on) => {
  const r = await live($, on, { dashera: true, connected: false })
  await $.tool.call({ tool: `${D}name_my_session`, name: 'x' } as never)
  expect(r.seen.find(s => s.tool === `${D}name_my_session`)!.args.session).toBe(CODE)
  await r.clock.advance(POLL_MS * 2)
  expect(r.prompts).toEqual([notConnectedNote(CODE)])
})

test('onConfirmed: only a confirmed connector\'s tools', () => {
  const c = new Set([D])
  expect(onConfirmed(`${D}wake_status`, c)).toBe(true)
  expect(onConfirmed(`${CDS}wake_status`, c)).toBe(false)
  expect(onConfirmed('wake_status', c)).toBe(false)
  expect(onConfirmed(`${D}wake_status`, new Set())).toBe(false)
})
