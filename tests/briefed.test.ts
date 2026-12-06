import { expect, test } from 'claude-code/testing'
import {
  takesActivity,
  takesContext,
  takesDelivered,
  takesDeliveryBroken,
  takesDeliveryResult,
  takesInstance,
  takesPrevious,
  takesTurnStarted,
} from '../hooks/register'

// The plugin's tool list carries a name and a description only (no input
// schema), and a Dashera on the core list briefs wake_status to 400
// characters. This is that description as Dashera's toolsForMode(list
// "core") gives it (6 Dec 2026, lib/agent-cli wakeStatusBrief test): every
// capability check must read true from it.
const BRIEFED =
  'Yes or no: is anything new addressed to you in Dashera since your last check-in (a message, @mention, reply, comment or task assignment)? The plugin reads the fields it may send from this line: instance, previousSessionId, turnStartedAt, deliveredMarker, deliveryResult, deliveryBroken, activityAt, contextTokens.'

test('every capability check reads true from the briefed core-list description', () => {
  const t = { description: BRIEFED }
  expect(BRIEFED.length).toBeLessThanOrEqual(400)
  for (const takes of [
    takesContext,
    takesInstance,
    takesPrevious,
    takesTurnStarted,
    takesDelivered,
    takesActivity,
    takesDeliveryResult,
    takesDeliveryBroken,
  ]) {
    expect(takes(t)).toBe(true)
  }
})
