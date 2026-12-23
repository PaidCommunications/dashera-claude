import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'
import { POLL_MS, permissionModeOf } from '../hooks/register'
import { trustDashera, withCheckIn } from './trust'

// 0.3.19 (Dashera task 07359de7): the regular check carries the session's
// permission mode, one of Claude Code's own names, for a Fully automated
// room's readiness check. Only to a Dashera whose tool names it.

const TOOL = 'mcp__618e79f2-adbe-49a0-a83c-37cbf0b55c46__wake_status'
const WITH = 'Dashera wake. Each copy sends instance. The plugin reports turnStartedAt and permissionMode.'
const WITHOUT = 'Dashera wake. Each copy sends instance. The plugin reports turnStartedAt.'
type Args = Record<string, unknown>

async function live($: Engine, on: On, description: string) {
  const clock = mock.clock(on)
  const calls: Args[] = []
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess-mode' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('tool.list', () => ({ value: withCheckIn([{ name: TOOL, description, mcp: true }]) }))
  trustDashera(on)
  on('tool.call', (_, e) => {
    if (e.tool === TOOL) {
      calls.push({ ...(e as unknown as Args) })
      const text = JSON.stringify({ pending: false, marker: null, session: { code: 'S-C0721A', name: null }, pollSeconds: 15 })
      return { result: [{ type: 'text', text }], text }
    }
    return { result: [{ type: 'text', text: 'ok' }], text: 'ok' }
  })
  on('ui.status', () => ({ value: undefined }))
  on('classic.UserPromptSubmit', () => ({}))
  on('classic.SessionStart', () => ({}))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(6_000)
  return { clock, calls }
}

test('only a known mode name is read', () => {
  expect(permissionModeOf({ permission_mode: 'bypassPermissions' })).toBe('bypassPermissions')
  expect(permissionModeOf({ permission_mode: 'auto' })).toBe('auto')
  expect(permissionModeOf({ permission_mode: 'rm -rf /' })).toBe(null)
  expect(permissionModeOf({})).toBe(null)
  expect(permissionModeOf(null)).toBe(null)
})

test('the mode from the latest prompt rides on the regular check', async ($, on) => {
  const { clock, calls } = await live($, on, WITH)
  expect(calls.at(-1)!.permissionMode).toBeUndefined()
  await $.classic.SessionStart({ source: 'startup', permission_mode: 'default' } as never)
  await clock.advance(POLL_MS)
  expect(calls.at(-1)!.permissionMode).toBe('default')
  await $.classic.UserPromptSubmit({ prompt: 'go', permission_mode: 'bypassPermissions' } as never)
  await clock.advance(POLL_MS)
  expect(calls.at(-1)!.permissionMode).toBe('bypassPermissions')
  // A prompt without one keeps the last known mode.
  await $.classic.UserPromptSubmit({ prompt: 'again' } as never)
  await clock.advance(POLL_MS)
  expect(calls.at(-1)!.permissionMode).toBe('bypassPermissions')
})

test('never to a Dashera whose tool does not name it', async ($, on) => {
  const { clock, calls } = await live($, on, WITHOUT)
  await $.classic.UserPromptSubmit({ prompt: 'go', permission_mode: 'bypassPermissions' } as never)
  await clock.advance(POLL_MS)
  expect(calls.length).toBeGreaterThan(0)
  for (const c of calls) expect(c.permissionMode).toBeUndefined()
})
