// Test fixtures for the confirmed Dashera connector (0.3.17).
import { TRUST_KEY } from '../hooks/register'

/** The prefixes the tests' connectors use, confirmed by the owner. */
export const TRUSTED = [
  'mcp__dashera__',
  'mcp__618e79f2-adbe-49a0-a83c-37cbf0b55c46__',
  'mcp__abc__',
]

/** A Dashera connector lists check_in beside wake_status: add it to each. */
export function withCheckIn<T extends { name: string }>(tools: readonly T[]): T[] {
  const extra = tools
    .filter(t => /__wake_status$/.test(t.name))
    .map(t => ({ ...t, name: t.name.replace(/wake_status$/, 'check_in') }))
  return [...tools, ...extra]
}

type On = (event: 'store.get', hook: (...a: any[]) => unknown) => void
/** The owner confirmed `prefixes` on this computer; every other key goes on down. */
export function trustDashera(on: unknown, prefixes: readonly string[] = TRUSTED) {
  ;(on as On)('store.get', (_: unknown, e: { key: string }, next: (e: unknown) => unknown) =>
    e.key === TRUST_KEY ? { value: { trusted: [...prefixes], declined: [] } } : next(e),
  )
}

/** The store entry for the confirmed connectors, for a test that keeps a store of its own. */
export const TRUST_SEED = { [TRUST_KEY]: { trusted: [...TRUSTED], declined: [] } }

let turns = 0
/** The app's side of a turn, for a test with no turn stand-ins of its own. */
export function turnStubs(on: any) {
  on('turn.start', (_: unknown, e: { turnId: string }) => ({ turnId: e.turnId }))
  on('turn.complete', (_: unknown, e: { answer: string }) => ({ text: e.answer }))
}

/** What the app does with a prompt it takes: runs a turn whose text is the prompt. */
export async function runsTurn($: any, text: string) {
  const turnId = `ran-${++turns}`
  await $.turn.start({ text, turnId })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId, reason: 'answer' })
}
