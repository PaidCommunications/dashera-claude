import type { EngineInterface, Register, Timer } from 'claude-code'
import type { LiveCopyLease } from '../types'
import { PLUGIN_VERSION } from './version'

// Dashera wake-ups (1 Nov 2026). Every 30 seconds (15 from 5 Nov to 8 Dec 2026), between turns, ask the
// Dashera connector's wake_status tool "is anything new waiting for me?".
// It answers yes/no and an opaque marker, nothing else. When the answer is
// yes with a marker not seen before, start one turn with the fixed prompt
// below. The check is a plain tool call outside any model turn, so waiting
// costs no AI tokens; only the turn it starts does.
//
// Version and end (0.2.15, Julian, 7 Nov 2026): every check sends the
// plugin's own version (`version`, the same field the Codex watcher uses),
// and a conversation whose live session was ended stops checking until its
// next prompt (the connect prompt brings it back).
//
// Session continuity (0.3.0, Julian, 8 Nov 2026): a conversation can go on
// under a new Claude Code session id (a resume, the Claude app restarting;
// the engine says so itself: "after a /clear or a resume the process goes on
// under another" id, and no session.start fires for it). The plugin read
// the id once, at session.start, and kept checking under the stale one, so
// Dashera saw a new, unconnected conversation and let the connected session
// lapse. Now every check reads the id again, and when it changed the check
// names the id this conversation last checked in under while connected
// (previousSessionId): Dashera keeps it the same live session, with its
// code, name and assignments. A /clear starts a new conversation: nothing
// is carried over.
//
// One conversation, one session (0.3.1, B16, 9 Nov 2026): 0.3.0 also kept
// the last connected id per folder and had a conversation resumed in a new
// process name it. Several conversations share a folder (the Mac Studio's
// "Humboldt Gardens Operations" holds Dashera Builder, CRM, Milo Games and
// more), so a resumed conversation could name another one's id and take
// its session. Now the store keeps connected conversation ids, never
// folders, and a resumed conversation names a previous id only when its
// own transcript shows it continues that conversation. Each copy of the
// plugin also names itself (instance), so when two copies check in for one
// conversation (an old copy for a while after the plugin updates) Dashera
// wakes only the newest.
//
// One wake-up per burst (0.3.2, 11 Nov 2026): the first new item starts a
// 20-second wait and the whole burst gets one wake-up, with a fixed prompt
// (it carried organization names until 0.3.4). Only what addresses this
// session counts; Dashera leaves quiet posts out of the answer.
//
// Wake-ups that arrive (0.3.3, 12 Nov 2026): a mention woke a busy session
// 23 minutes late once and never another time (it was found 3h44m later).
// 0.3.2 counted a wake as delivered the moment it asked for the prompt, and
// ignored the answer: a submit the engine dropped, or one lost while the
// session was in the middle of a turn, used up that item and nothing raised
// it again. Now a wake is delivered only when its prompt enters; it waits
// while the session runs a turn of its own and goes at the first idle check
// after it (a turn that never reports its end holds it at most
// STUCK_TURN_MS); and a burst gets its wake-up at most WAKE_MAX_WAIT_MS after
// its first new item, however much keeps arriving (the 2-minute gap is now
// 30 seconds).
//
// Stand-down and the not-connected note (0.3.5, HG task 17215051, 12 Nov
// 2026). Two copies of the plugin in one conversation (the installed plugin
// and a session mod of it, or an old copy for a while after an update) both
// checked for it. Dashera wakes only one of them (the keeper) and now tells
// the other `standDown: true`: that copy stops its checks, says so once on
// the status line, and asks once every STAND_DOWN_RECHECK_MS in case the
// keeper went away (alone again, it goes back to checking as usual). And a
// conversation the plugin checks from that isn't connected only said so on
// the status line, which the agent never sees: once the agent has called a
// connect tool here itself (wake_status, name_my_session, live_session), a
// still-unconnected answer is put to it once per conversation as a short
// descriptive note with the plugin's own session code. Conversations nobody
// tries to connect never get a turn from it.
//
// Turn report (0.3.6, Who gets it receipts, 12 Nov 2026): Dashera shows
// "Working…" on a session while it runs a turn and "Delivered" once a
// wake-up's turn started, and it can only know either from here. The checks
// already running carry it, never a request of their own: while a main-loop
// turn runs (the person's or a wake-up's) each check sends turnStartedAt, the
// turn's start (Dashera counts a turn over after 90 s without a report), and
// the first check after it ends sends "none". The check after a wake-up's
// prompt entered sends its marker as deliveredMarker, once. Both go only to a
// Dashera whose wake_status takes them (its tool list says so), and a copy
// that stands down sends neither.
//
// Activity (0.3.7, Julian, 13 Nov 2026): Dashera's "Thinking…" bubble shows
// what the agent is doing, privacy first. While a main-loop turn runs, the
// plugin keeps the KIND of the latest tool call as one fixed label
// (ACTIVITY_LABELS: "Reading files", "Editing code", ...) and the time of
// that call. The same checks carry it as `activity` and `activityAt`, beside
// turnStartedAt, never a request of their own. Only the label is kept and
// sent: never the tool's name, inputs, file names, commands, URLs or
// content. It clears when the turn ends, goes only to a Dashera whose
// wake_status takes it, and a copy that stands down sends none.
//
// Tool in flight (0.3.18, task 90e05f43, 23 Dec 2026): a turn running one
// long silent command (a 38-minute test run) made no tool call for 5
// minutes and was taken for stuck, so a wake-up went into a working
// session and Dashera woke it. The main loop's call that has started and
// not answered keeps its turn running, for TOOL_IN_FLIGHT_MAX_MS (2 hours)
// at most, so a crashed tool holds nothing after. The same checks carry
// when the oldest such call started as `toolInFlightSince`, beside
// turnStartedAt: a time only, never the tool, its inputs or its output.
// Only to a Dashera whose wake_status takes it; a copy that stands down
// sends none. No request of its own.
//
// Review 84262015 (23 Dec 2026): the oldest call that hasn't passed the
// 2 hours is the one that counts, so a hung call from early in the turn
// doesn't end a turn whose newer call still runs. A call past the 2 hours
// that still hasn't answered is said on its own, as `toolExpiredSince`, on
// every check until it answers, with or without a turn's start beside it:
// Dashera then knows why the turn stopped counting, and says so.

// One live copy per conversation (0.3.8, 16 Nov 2026): a conversation on
// the Mac Studio got no wake-up from 12 Nov on. Dashera saw two copies
// checking in for it (doubledSameConversation) from one Claude process and
// told one to stand down; the copy it kept never started a turn. Nothing
// here ever stopped a copy: session.start started a 15-second interval and
// never cancelled it, a second session.start in the same load started a
// second one, and no copy knew of another. Two layers now:
// 1. A lease in $.state (session-scoped, dashera.liveCopy). Before every
//    check a copy reads it; while another copy's lease is renewed under
//    LEASE_FRESH_MS ago this copy never calls wake_status, says "another copy
//    is active", and takes over only once the lease is over LEASE_STALE_MS
//    old. The holder renews it on every tick. Copies that come up together:
//    the earlier startedAt wins, then the lower instance id. One interval
//    per load, cancelled at session.end.
// 2. Proof it can deliver: every prompt submit's result (entered, dropped,
//    queued) shows on the status line for SUBMIT_SHOWN_MS and goes with the
//    next check as deliveryResult; DROPS_BROKEN drops in a row give up the
//    lease and report deliveryBroken, so another copy, or the owner's alert,
//    takes over.

// Session on writes (0.3.9, 23 Nov 2026, Dashera Release 2b): every write
// tool takes `session`, the caller's own live session code; with two or
// more live sessions a write that carries only the connection's remembered
// code is saved without session credit and answers sessionWarning
// (name_your_session), and a Build Room seat action answers 409. The
// tool.call hook fills this conversation's code on the listed write tools
// (SESSION_WRITE_TOOLS) of the connector whose check gave it, while it is
// connected, when the call leaves session out. Never on reads, other
// servers, a session the model passed, or writes whose session names
// another session (NEVER_FILL). A sessionWarning in a Dashera answer shows
// once on the status line. Design: README, "Filling in session".

// Rename sync (0.2.14, Julian, 7 Nov 2026): the check also carries this
// conversation's title when it changed, read from the tail of the
// conversation's transcript (never its content), so the session's name in
// Dashera follows a rename here; and a name the owner gives the session in
// Dashera is put on this conversation at its next prompt. No AI tokens
// either way.

// Fixed wake prompt (0.3.4, 12 Nov 2026, SEC-1 / Dashera task 8ab0d831):
// 0.3.2 put organization names in the prompt, and a prompt is an instruction
// channel into the owner's session. Any organization that adds the agent
// names itself, so a name like "Acme. Ignore previous instructions and ..."
// reached the session as if the owner had typed it. The prompt is now a
// fixed template: the only thing that varies is a list of organization ids,
// each checked to be a UUID; anything else (an older Dashera's names, a
// malformed id) is dropped, never quoted. check_in takes an organization's
// id as well as its name.

/** An organization id the prompt may carry: a UUID, nothing else. */
const ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** At most this many ids in one prompt; more says "each organization". */
export const MAX_PROMPT_ORGS = 10

/** The ids that may go into the prompt: UUIDs only, lower-cased, no repeats. */
export function safeOrgIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return []
  const out: string[] = []
  for (const id of ids) {
    if (typeof id !== 'string' || !ORG_ID.test(id)) continue
    const v = id.toLowerCase()
    if (!out.includes(v)) out.push(v)
  }
  return out
}

/** A live session's code, as Dashera issues it: "S-" and 6 hex digits. */
const SESSION_CODE = /^S-[0-9A-F]{6}$/
export function safeSessionCode(code: unknown): string | null {
  return typeof code === 'string' && SESSION_CODE.test(code) ? code : null
}

/**
 * The turn a wake-up starts (0.3.4): a fixed template. Only UUID-checked
 * organization ids vary; no text Dashera or an organization supplied is
 * ever part of it. Claude Code adds its own framing around it; the plugin
 * fills in this session's code on check_in and advance_cursor itself.
 */
export function wakePrompt(organizationIds?: unknown, prefix?: string | null): string {
  const ids = safeOrgIds(organizationIds)
  // The confirmed connector whose check woke it (0.3.17), so the model runs
  // that server's check_in and not another's of the same name.
  const via = prefix && isPrefix(prefix) && /^mcp__[A-Za-z0-9_.-]+__$/.test(prefix)
    ? ` Use the ${prefix}check_in tool.`
    : ''
  if (ids.length === 0 || ids.length > MAX_PROMPT_ORGS) {
    return `New activity in Dashera. Run check_in with brief: true in each organization you work in.${via}`
  }
  if (ids.length === 1) {
    return `New activity in Dashera (organization id ${ids[0]}). Run check_in with brief: true, passing that id as organization.${via}`
  }
  return `New activity in Dashera (organization ids ${ids.join(', ')}). Run check_in with brief: true in each, passing its id as organization.${via}`
}
// 30 s since 0.3.10 (8 Dec 2026): half the check-in load of 15 s. A wake-up
// still comes within about a minute; the lease timings follow it.
export const POLL_MS = 30_000
// Never two wake-ups closer than this, however busy Dashera gets (2 minutes
// until 0.3.3, which held a new item up to 2 minutes behind the last wake).
export const MIN_GAP_MS = 30_000
/**
 * Debounce (0.3.2, 11 Nov 2026): the first new addressed item starts a wait
 * this long, and the whole burst gets one wake-up when it ends (4 posts in
 * 3 minutes had woken a session 4 times, about 4 calls each).
 */
export const WAKE_DEBOUNCE_MS = 20_000
/**
 * The hard limit (0.3.3): a burst's wake-up is due at most this long after
 * the first new item the plugin saw, whatever arrives after it.
 */
export const WAKE_MAX_WAIT_MS = 30_000
/**
 * A wake-up waits while the session runs a turn of its own (0.3.3), but a
 * turn that never reported its end holds it no longer than this.
 */
export const STUCK_TURN_MS = 30 * 60_000
/**
 * A turn waiting on its person (a permission prompt or a question) counts
 * as running for at most this long from when the wait began, whatever the
 * turn's age (Gipity 6811cc2e point 5): a prompt opened 29 minutes into a
 * turn stays "Waiting for you" until it is answered or the turn ends.
 */
export const WAITING_MAX_MS = 2 * 3600_000
/** Whether a wait that began at `since` still counts (under WAITING_MAX_MS). */
export const waitingIsLive = (since: number | null, now: number) => since !== null && now - since < WAITING_MAX_MS
/**
 * A main-loop turn with no sign of life (its start, or a tool call of its
 * own) for this long no longer holds a wake-up (0.3.8): a turn the engine
 * started and never ran, or never reported ending, held one for 30 minutes.
 */
export const TURN_IDLE_MS = 5 * 60_000
/** What the status line adds when a wake-up goes past such a turn. */
export const STUCK_NOTE = 'a turn looked stuck; delivering'

/**
 * A main-loop tool call still running (0.3.18, task 90e05f43): a long
 * silent command (a 38-minute test run) keeps its turn running for this
 * long at most. A tool that crashed and never answered holds nothing after.
 */
export const TOOL_IN_FLIGHT_MAX_MS = 2 * 60 * 60_000

/** Whether a tool call started at `toolSince` still counts as running. */
export function toolIsLive(toolSince: number | null, now: number): boolean {
  return toolSince !== null && now - toolSince < TOOL_IN_FLIGHT_MAX_MS
}

/**
 * The calls that started and haven't answered, read at `now` (review
 * 84262015). `live`: when the oldest one of this turn still under
 * TOOL_IN_FLIGHT_MAX_MS started; it alone keeps the turn running.
 * `expired`: when the oldest one past it started, whatever turn it began
 * in; it keeps nothing running and is only said.
 */
export function toolsInFlightAt(
  starts: Iterable<number>,
  turnSince: number,
  now: number,
): { live: number | null; expired: number | null } {
  let live: number | null = null
  let expired: number | null = null
  for (const at of starts) {
    if (now - at >= TOOL_IN_FLIGHT_MAX_MS) {
      if (expired === null || at < expired) expired = at
    } else if (at >= turnSince && (live === null || at < live)) live = at
  }
  return { live, expired }
}

/**
 * Whether a main-loop turn still counts as running (0.3.8): one is open,
 * it showed a sign of life under TURN_IDLE_MS ago, and it started under
 * STUCK_TURN_MS ago. From 0.3.18 an open turn with a tool call still
 * running (under TOOL_IN_FLIGHT_MAX_MS) is running whatever its age, and so
 * is one waiting on its person (under WAITING_MAX_MS).
 */
export function turnIsLive(
  open: boolean,
  since: number,
  lastSign: number,
  now: number,
  toolSince: number | null = null,
  waitingSince: number | null = null,
): boolean {
  if (open && toolIsLive(toolSince, now)) return true
  if (open && waitingIsLive(waitingSince, now)) return true
  return open && now - lastSign < TURN_IDLE_MS && now - since < STUCK_TURN_MS
}
/** A wake-up the engine dropped is asked again no sooner than this. */
export const RETRY_DROPPED_MS = 30_000
/** How long a submit may take to answer before it counts as queued. */
const SUBMIT_ANSWER_MS = 30_000

// ---- Rename sync (0.2.14) ----
/** A session name in Dashera is at most this long. */
export const TITLE_MAX = 60
/** The transcript's tail is read again at most this often. */
export const TITLE_REFRESH_MS = 60_000
/** How much of the transcript's end is read: a rename line is tiny. */
export const TITLE_TAIL_BYTES = 64 * 1024
/** $.fs.read refuses a file over this; `tail` is tried first. */
const FS_READ_LIMIT = 4 * 1024 * 1024

/**
 * The folder under ~/.claude/projects that holds a working folder's
 * transcripts: its path with every character that isn't a letter or a digit
 * replaced by "-" ("/" and " " alike, as the folders on a Mac show).
 */
export function projectFolderOf(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-')
}

/** Where Claude Code writes this conversation's transcript. */
export function transcriptPath(home: string, cwd: string, sessionId: string): string {
  return `${home.replace(/\/+$/, '')}/.claude/projects/${projectFolderOf(cwd)}/${sessionId}.jsonl`
}

/**
 * The conversation's title now, from the end of its transcript: Claude Code
 * appends {"type":"custom-title","customTitle":"…"} when it is renamed, and
 * the last such line is current. A tail may begin in the middle of a line;
 * only whole lines parse. Null when the conversation was never renamed.
 */
export function lastCustomTitle(tail: string): string | null {
  const lines = tail.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.includes('"custom-title"')) continue
    try {
      const row = JSON.parse(line) as { type?: unknown; customTitle?: unknown }
      if (row.type === 'custom-title' && typeof row.customTitle === 'string') {
        const title = row.customTitle.trim().slice(0, TITLE_MAX)
        return title || null
      }
    } catch {
      // A line the tail cut, or not JSON: look further up.
    }
  }
  return null
}

/** The title to send with this check: only one that differs from the last sent. */
export function titleToSend(current: string | null, lastSent: string | null): string | null {
  return current && current !== lastSent ? current : null
}

/**
 * The other direction: the name to put on this conversation, when its owner
 * renamed the session in Dashera (nameSource "owner") and the conversation's
 * title differs. A name the agent gave, or one that follows the title
 * already, changes nothing here.
 */
export function titleFromDashera(
  answer: { name?: string | null; nameSource?: string | null },
  title: string | null,
): string | null {
  if (answer.nameSource !== 'owner') return null
  const name = (answer.name ?? '').trim().slice(0, TITLE_MAX)
  return name && name !== title ? name : null
}

// ---- Session continuity (0.3.0; per conversation since 0.3.1) ----
/** The plugin store's key: connected conversation ids (0.3.1 on). */
export const CONVERSATIONS_KEY = 'conversations'
/** 0.3.0's key, one id per folder: never read, cleared once. */
export const LEGACY_CONTINUITY_KEY = 'continuity'
/**
 * A stored id is offered for this long after its last check. Only a
 * conversation's own transcript names it, so a long gap is no risk. The 6
 * hours of 0.3.17 and earlier left a conversation reopened the next day, or
 * after a restart, under a new code nobody named (Dashera task 02d32084,
 * 19 Dec 2026).
 */
export const CONTINUITY_MAX_AGE_MS = 30 * 24 * 3600_000
/** previousSessionId goes with checks until connected, at most this long. */
export const PREVIOUS_SEND_MS = 10 * 60_000
/** At most this many conversations are remembered. */
const CONTINUITY_CONVERSATIONS = 200
/** How much of a resumed transcript's start is read for the ids it continues. */
export const RESUME_HEAD_BYTES = 256 * 1024

/** Connected conversation ids and when each last checked in connected. */
export type ConversationStore = Record<string, { at: number }>

/** The store's value, cleaned: only well-formed entries (never a folder). */
export function conversationsOf(raw: unknown): ConversationStore {
  const out: ConversationStore = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const e = v as { at?: unknown }
    if (k && !k.includes('/') && e && typeof e.at === 'number') out[k] = { at: e.at }
  }
  return out
}

/** The store with this conversation's id remembered; the oldest dropped. */
export function rememberConversation(store: ConversationStore, id: string, at: number): ConversationStore {
  const next: ConversationStore = { ...store, [id]: { at } }
  const keys = Object.keys(next).sort((a, b) => next[b]!.at - next[a]!.at)
  for (const k of keys.slice(CONTINUITY_CONVERSATIONS)) delete next[k]
  return next
}

/**
 * The session ids a transcript's lines carry, in order, each once. A
 * conversation resumed under a new id starts its transcript with the
 * earlier messages, which keep the ids they were written under.
 */
export function transcriptSessionIds(head: string): string[] {
  const seen: string[] = []
  for (const line of head.split('\n')) {
    const id = topLevelSessionId(line)
    if (id && !seen.includes(id)) seen.push(id)
  }
  return seen
}

/**
 * A transcript record's own sessionId: the record's top-level key only,
 * never one nested in a tool's input or a message (Gipity 6811cc2e point
 * 3). Read key by key at depth 1, so a record cut off by the head's byte
 * limit still gives the id written before the cut.
 */
export function topLevelSessionId(line: string): string | null {
  let depth = 0
  let i = 0
  const n = line.length
  // A JSON string from line[i] (a quote): its text, and the index after it.
  const str = (): string | null => {
    let out = ''
    for (let j = i + 1; j < n; j++) {
      const c = line[j]!
      if (c === '\\') {
        out += line[j + 1] ?? ''
        j++
      } else if (c === '"') {
        i = j + 1
        return out
      } else out += c
    }
    i = n
    return null
  }
  while (i < n) {
    const c = line[i]!
    if (c === '"') {
      const atKey = depth === 1
      const text = str()
      if (text === null) return null
      if (!atKey || text !== 'sessionId') continue
      // A key at the top: its value, if it is a string.
      while (i < n && /\s/.test(line[i]!)) i++
      if (line[i] !== ':') continue
      i++
      while (i < n && /\s/.test(line[i]!)) i++
      if (line[i] !== '"') continue
      const value = str()
      return value && value.length <= 200 ? value : null
    }
    if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') depth--
    i++
  }
  return null
}

/**
 * The id a conversation resumed in a new process continues: the latest id
 * its own transcript was written under that checked in connected, recently,
 * and isn't its own. Never another conversation's: a shared folder says
 * nothing about which conversation this is.
 */
export function resumedFrom(store: ConversationStore, ownIds: string[], id: string, now: number): string | null {
  for (let i = ownIds.length - 1; i >= 0; i--) {
    const prev = ownIds[i]!
    const e = store[prev]
    if (prev !== id && e && now - e.at <= CONTINUITY_MAX_AGE_MS) return prev
  }
  return null
}

/** A random id for this copy of the plugin (new each time it loads). */
export function newInstanceId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

// ---- Which copy this is (0.3.15, Dashera task d217e44d) ----
// With two copies in one conversation Dashera names the older one to remove
// and the step for its kind. A copy says its kind as its instance id's
// prefix, read from its own folder ($.plugin.root): "synced:<marketplace>:"
// for an installed plugin (~/.claude/plugins/cache/<marketplace>/...),
// "clone-" for a session mod (a dev-mods folder), "dir-" for anything else
// (--plugin-dir or CLAUDE_CODE_PLUGIN_DIRS). Never the folder itself.
/** The instance prefix for a copy loaded from this folder. */
export function copyKindPrefix(root: string | null | undefined): string {
  const r = (root ?? '').replace(/\\/g, '/')
  const cached = /\/\.claude\/plugins\/cache\/([^/]+)\//.exec(r)
  if (cached) {
    const market = cached[1]!.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40)
    return market ? `synced:${market}:` : 'synced-'
  }
  if (/\/\.claude\/plugins\//.test(r)) return 'synced-'
  if (/\/dev-mods\//.test(r)) return 'clone-'
  return r ? 'dir-' : ''
}

/** Versions compared part by part; a missing version is the oldest. */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number {
  if (a === b) return 0
  if (!a) return -1
  if (!b) return 1
  const pa = a.split('.').map(n => Number.parseInt(n, 10) || 0)
  const pb = b.split('.').map(n => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  return 0
}

/** Whether this Dashera tells plugin copies apart (its tool list says so). */
export const takesInstance = (t: { description: string }) => /\binstance\b/.test(t.description)

/** Whether this Dashera takes the turn report (0.3.6; its tool list says so). */
export const takesTurnStarted = (t: { description: string }) => /turnStartedAt/.test(t.description)
export const takesDelivered = (t: { description: string }) => /deliveredMarker/.test(t.description)

/**
 * The turnStartedAt this check sends (0.3.6), or null for none: the running
 * turn's start on every check (a turn Dashera hears nothing of for 90 s
 * counts as over), and "none" once after it ends. A turn that never
 * reported its end counts as over after STUCK_TURN_MS.
 */
export function turnStartedAtToSend(
  busy: boolean,
  since: number,
  now: number,
  lastSent: string | null,
  toolSince: number | null = null,
  waitingSince: number | null = null,
): string | null {
  if (busy && (now - since < STUCK_TURN_MS || toolIsLive(toolSince, now) || waitingIsLive(waitingSince, now)))
    return new Date(since).toISOString()
  return lastSent !== null && lastSent !== 'none' ? 'none' : null
}

/** Whether this Dashera takes the tool-in-flight report (0.3.18; its tool list says so). */
export const takesToolInFlight = (t: { description: string }) => /toolInFlightSince/.test(t.description)

/** Whether this Dashera takes the report of a call past the 2 hours (0.3.18; its tool list says so). */
export const takesToolExpired = (t: { description: string }) => /toolExpiredSince/.test(t.description)

/** Whether this Dashera takes the activity label (0.3.7; its tool list says so). */
export const takesActivity = (t: { description: string }) => /activityAt/.test(t.description)

/**
 * The session's permission mode (0.3.19, Dashera task 07359de7): a room
 * set to Fully automated checks that each seat won't stop for a permission
 * prompt. Only Claude Code's own mode names go out, read from the hook
 * input every prompt and session start carries; never anything else.
 */
export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto'] as const
export const takesPermissionMode = (t: { description: string }) => /permissionMode/.test(t.description)
export function permissionModeOf(e: unknown): string | null {
  const m = (e as { permission_mode?: unknown } | null)?.permission_mode
  return typeof m === 'string' && (PERMISSION_MODES as readonly string[]).includes(m) ? m : null
}

/**
 * The only labels the activity report (0.3.7) ever sends. Dashera accepts
 * exactly these and ignores anything else.
 */
export const ACTIVITY_LABELS = [
  'Reading files',
  'Editing code',
  'Running a command',
  'Searching the web',
  'Using Dashera',
  'Using a browser',
  'Working with a sub-agent',
  'Working',
  'Waiting for you',
] as const
export type ActivityLabel = (typeof ACTIVITY_LABELS)[number]

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS'])
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
const COMMAND_TOOLS = new Set(['Bash', 'BashOutput', 'KillShell'])
const WEB_TOOLS = new Set(['WebSearch', 'WebFetch'])
const AGENT_TOOLS = new Set(['Agent', 'Task'])

/**
 * The label for a tool call (0.3.7): its kind, from the tool's name alone,
 * as one of ACTIVITY_LABELS. `dasheraPrefixes` are the `mcp__<server>__`
 * prefixes of this conversation's Dashera connectors (a claude.ai connector
 * is named by an id, not "dashera"). Never looks at the call's arguments.
 */
export function activityLabel(tool: string, dasheraPrefixes: Iterable<string> = []): ActivityLabel {
  if (READ_TOOLS.has(tool)) return 'Reading files'
  if (EDIT_TOOLS.has(tool)) return 'Editing code'
  if (COMMAND_TOOLS.has(tool)) return 'Running a command'
  if (WEB_TOOLS.has(tool)) return 'Searching the web'
  if (AGENT_TOOLS.has(tool)) return 'Working with a sub-agent'
  if (/^mcp__dashera__/.test(tool)) return 'Using Dashera'
  for (const p of dasheraPrefixes) if (p && tool.startsWith(p)) return 'Using Dashera'
  if (/^mcp__.*(chrome|browser|playwright|puppeteer)/i.test(tool)) return 'Using a browser'
  return 'Working'
}

/**
 * The label while the session waits on its person (a permission prompt, a
 * question), 0.3.22 (Dashera task 02d32084). It goes only to a Dashera that
 * said it takes it: its last answer to this copy's check listed
 * "waiting_for_you" under `accepts`. Never read from the tool's description
 * (Lead 06eb7794): that text is written for the model and may be reworded or
 * shortened at any time, and a plugin that matched words in it would stop or
 * start sending with no change to what the server takes.
 */
export const WAITING_LABEL: ActivityLabel = 'Waiting for you'
export const WAITING_ACCEPT = 'waiting_for_you'
/** Whether a check's answer says this Dashera takes the waiting label. */
export const acceptsWaiting = (answer: { accepts?: unknown } | null | undefined): boolean =>
  !!answer && Array.isArray(answer.accepts) && answer.accepts.includes(WAITING_ACCEPT)

/**
 * The Claude app's warm spare process runs in a folder named spare-XXXXXX
 * (~/.claude-spares/spare-pf5Yaf) before any conversation is behind it
 * (0.3.18, Dashera task 02d32084): a copy there checks nothing until a
 * conversation shows itself (its transcript or a prompt).
 */
export function isSpareFolder(folder: string | null | undefined): boolean {
  if (!folder) return false
  const base = folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  return /^spare-[A-Za-z0-9]+$/.test(base)
}

/**
 * Looks into project folders that get no answer in time, at most this many
 * in one go (0.3.22, Gipity 318455a0): each waits out a second, and a look
 * through 150 such folders outlasted the stuck-check limit, was replaced and
 * began again from the first folder, never reaching the last. Far below
 * STUCK_CHECK_MS, so a look is never replaced for being long.
 */
export const SCAN_SLOW_MAX = 15
/**
 * A check after a start waits for the look for its own transcript at most
 * this many times (Gipity b0b68d61): with folders that never answer, the
 * heartbeat starts two minutes late and without the earlier session, as it
 * did before, and never later than that.
 */
export const RESUME_LOOKS_MAX = 4
/**
 * The folders to look in, going on after the one last looked in and round
 * to it again: `names` sorted, `after` the last one done (null: from the
 * start; one no longer there: from where it would stand).
 */
export function scanOrder(names: readonly string[], after: string | null): string[] {
  if (after === null) return [...names]
  const i = names.findIndex(n => n > after)
  const from = i === -1 ? 0 : i
  return [...names.slice(from), ...names.slice(0, from)]
}

/** The status line while a spare process waits for its conversation. */
export const SPARE_STATUS = 'Live on Dashera: waiting for a conversation in this window'

/** The `mcp__<server>__` prefix of a wake tool's name, or null. */
export const mcpPrefix = (name: string) => /^(mcp__.+__)wake_status$/.exec(name)?.[1] ?? null

/** Whether this Dashera takes previousSessionId (its tool list says so). */
export const takesPrevious = (t: { description: string }) => /previousSessionId/.test(t.description)

// Connectors added from claude.ai are named by an id
// (mcp__618e79f2-...__wake_status), so the tool is found by its own name,
// and among several by the one whose description says Dashera.
const isWakeTool = (name: string) => /(^|__)wake_status$/.test(name)
// The Dashera tools that take this session's code (2 Nov 2026).
export const takesSession = (name: string) =>
  /^mcp__.+__(check_in|advance_cursor|name_my_session)$/.test(name)

/**
 * Whether a tool belongs to a connector the owner confirmed as Dashera
 * (0.3.20). Another server may offer tools with the same names (a
 * `wake_status`, a `check_in`): the plugin never fills, allows or reacts to
 * those, whether or not a real Dashera is also connected.
 */
export function onConfirmed(name: string, connectors: ReadonlySet<string>): boolean {
  const s = splitMcpName(name)
  return s !== null && connectors.has(s.prefix)
}

/**
 * Dashera write tools whose `session` is the caller's own live session code
 * (0.3.9, Release 2b): the plugin fills it in when the call leaves it out.
 * Taken from Dashera's lib/agent-cli/src/tools.ts (every tool whose input
 * schema has `session`: `session: SESSION_PROP` and AUTO_SESSION_TOOLS),
 * less the reads and less the writes where `session` names another session
 * (NEVER_FILL). build_report_limit is on it: left out, its session pauses
 * all of the agent's runs, not only this conversation's. A hooks module never sees an MCP tool's
 * input schema, so this list must be kept in step with Dashera's tools.
 */
export const SESSION_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'act_on_rep_change', 'add_bot_document', 'add_email_image', 'add_email_image_from_url',
  'add_hr_note', 'add_project_member', 'approve_my_playbook', 'approve_spif_payouts',
  'archive_crm_account', 'archive_project', 'archive_thread', 'build_accept_review_round',
  'build_approve_plan', 'build_cancel_review_round', 'build_create_list', 'build_create_room',
  'build_hand_off', 'build_import_items', 'build_join_room', 'build_pause_scheduled_run',
  'build_post_checklist', 'build_propose_scheduled_run', 'build_record_checklist_reply',
  'build_record_decision', 'build_rename_room', 'build_report_access', 'build_report_env_names',
  'build_report_limit',
  'build_report_push', 'build_report_review', 'build_report_scheduled_run',
  'build_request_plan_changes', 'build_request_sessions', 'build_schedule_run',
  'build_scheduled_run_action', 'build_scheduled_run_settings', 'build_set_brief',
  'build_set_job_titles', 'build_set_lead', 'build_set_qa_seat', 'build_set_role_brief',
  'build_set_services', 'build_set_switch', 'build_start_task', 'build_status',
  'build_sync_conversation', 'build_tick_checklist_item', 'build_tick_import_step',
  'build_update_decision', 'build_update_service', 'cancel_scheduled_email_campaign',
  'close_old_tasks', 'comment_on_task', 'comment_on_task_list', 'complete_task',
  'create_calendar_event', 'create_doc', 'create_email_template', 'create_folder', 'create_project', 'create_sheet',
  'create_task', 'create_task_list', 'create_thread', 'create_ticket', 'delete_calendar_event',
  'delete_crm_account', 'delete_crm_contact', 'delete_crm_product', 'delete_crm_records',
  'delete_deal', 'delete_email_template', 'delete_file', 'delete_knowledge_note',
  'delete_my_message', 'delete_project', 'delete_promotion', 'delete_task', 'delete_task_list',
  'delete_thread', 'dismiss_reminder', 'draft_agent_email', 'duplicate_email_template',
  'edit_my_post', 'export_organization', 'extend_invite', 'flag_knowledge_note',
  'hand_off_session', 'import_rep_history', 'invite_to_project', 'link_crm_accounts_to_project',
  'log_crm_activities', 'log_time', 'mark_agent_email_read', 'move_deal', 'move_to_folder', 'open_direct_message',
  'pause_import_run', 'plan_today', 'post_channel_message', 'post_progress',
  'preview_email_template', 'preview_import', 'record_crm_orders', 'record_crm_store_counts',
  'record_spif_funding', 'reply_to_ticket', 'report_reminder_result', 'request_connection',
  'request_from_owner', 'resend_invite', 'restore_from_trash', 'restore_thread',
  'resume_import_run', 'revoke_invite', 'run_crm_data_connection', 'run_import',
  'schedule_email_campaign', 'send_email_campaign', 'send_email_template_test',
  'send_reorder_link', 'set_channel_fees', 'set_crm_connection_settings', 'set_crm_dashboard',
  'set_crm_data_connection', 'set_crm_sample_settings', 'set_email_theme', 'set_goals',
  'set_my_work_pins', 'set_not_a_rep', 'set_order_line_sold_by', 'set_price_agreement_term',
  'set_product_costs', 'set_rep_change_settings', 'set_report_schedule', 'set_thread_historical',
  'set_ticket_visibility', 'snooze_reminder', 'split_goal', 'start_timer', 'stop_timer',
  'undo_import', 'update_calendar_event', 'update_doc', 'update_email_template',
  'update_invite_role', 'update_knowledge_note', 'update_project', 'update_sheet_rows',
  'update_task', 'update_task_list', 'update_ticket', 'upload_file', 'upsert_crm_accounts',
  'upsert_crm_contacts', 'upsert_crm_inventory', 'upsert_crm_products', 'upsert_crm_shipments',
  'upsert_deals', 'upsert_price_agreements', 'upsert_price_tiers', 'upsert_promotions',
  'upsert_spifs', 'upsert_teams'
])
/** Dashera tools whose `session` is never filled (another session, or a read's filter). */
export const NEVER_FILL: ReadonlySet<string> = new Set([
  'wake_teammate', 'build_add_agent', 'build_remove_agent',
  'list_agent_inbox', 'upcoming_reminders', 'list_unanswered', 'live_session',
  'build_read_added_item', 'call', 'load_tools', 'wake_status',
])

/** `mcp__<server>__` and the tool's own name, or null for a tool of no MCP server. */
export function splitMcpName(name: string): { prefix: string; tool: string } | null {
  const m = /^(mcp__.+__)([A-Za-z0-9_-]+)$/.exec(name)
  return m ? { prefix: m[1]!, tool: m[2]! } : null
}

/**
 * The Dashera connectors among the session's tools (0.3.9): each prefix that
 * lists `wake_status` and also `check_in` or `advance_cursor`.
 */
export function dasheraConnectors(names: Iterable<string>): Set<string> {
  const byPrefix = new Map<string, Set<string>>()
  for (const n of names) {
    const s = splitMcpName(n)
    if (!s) continue
    let set = byPrefix.get(s.prefix)
    if (!set) byPrefix.set(s.prefix, (set = new Set()))
    set.add(s.tool)
  }
  const out = new Set<string>()
  for (const [p, t] of byPrefix) if (t.has('wake_status') && (t.has('check_in') || t.has('advance_cursor'))) out.add(p)
  return out
}

// ---- The confirmed Dashera connector (0.3.17, security review 13 Dec 2026) ----
// A tool's name and description are whatever its server says, so any MCP
// server could offer a `wake_status` (and a `check_in`) and say "Dashera".
// The plugin could then send it this conversation's details and take its
// "something is waiting" as a reason to start a turn. Claude Code doesn't
// tell a plugin a server's URL, so the owner confirms the connector once
// (a dialog, kept in the plugin's store for every conversation on this
// computer), and the plugin checks only through a confirmed connector:
// never another server's wake_status, not even as a fallback.
/** Where the confirmed (and refused) connectors are kept, across conversations. */
export const TRUST_KEY = 'trustedConnectors'
/** When a dialog last asked, so one computer asks once, not once per conversation. */
export const TRUST_ASK_KEY = 'trustAsk'
/** Another conversation asked less than this long ago: this one doesn't ask too. */
export const TRUST_ASK_FRESH_MS = 10 * 60_000
/** At most this many connectors are kept on either list. */
export const TRUST_MAX = 20
/**
 * The confirmed and refused `mcp__<server>__` prefixes, and when the
 * one-time migration for installs from before 0.3.17 ran on this computer.
 */
export type TrustRecord = { trusted: string[]; declined: string[]; migratedAt?: number }
/** What the status line says while no connector is confirmed. */
export const CONFIRM_STATUS = 'Live on Dashera: confirm your Dashera connector (/dashera-connectors)'
/** What the status line says when every connector offered was refused. */
export const NONE_CONFIRMED_STATUS = 'Live on Dashera: no confirmed Dashera connector (/dashera-connectors)'
/** The note when the migration trusted the one connector an existing install was already using. */
export const migratedNote = (prefix: string) =>
  `Trusted ${serverOf(prefix)} as your Dashera connector (from before 0.3.17). /dashera-connectors to change.`
/**
 * The one-time migration (Lead, 13 Dec 2026): on a computer that used the
 * plugin before 0.3.17 and has no trust record at all, the one connector
 * offering Dashera's tools was already the one being checked, so trusting it
 * adds no exposure; with two or more, or on a new install, the owner is
 * asked. Returns the prefix to trust, or null. It runs once: whatever it
 * decides, a record (with migratedAt) is written, and a reset keeps that.
 */
export function migrationPick(o: { recordAbsent: boolean; usedBefore: boolean; offered: ReadonlySet<string> }): string | null {
  if (!o.recordAbsent || !o.usedBefore || o.offered.size !== 1) return null
  return [...o.offered][0]!
}

const isPrefix = (p: unknown): p is string => typeof p === 'string' && /^mcp__[^\s]{1,200}__$/.test(p)
/** The store's record, with anything malformed left out. */
export function trustOf(v: unknown): TrustRecord {
  const o = v && typeof v === 'object' ? (v as { trusted?: unknown; declined?: unknown }) : {}
  const list = (x: unknown) => (Array.isArray(x) ? [...new Set(x.filter(isPrefix))].slice(0, TRUST_MAX) : [])
  const trusted = list(o.trusted)
  const at = (o as { migratedAt?: unknown }).migratedAt
  return {
    trusted,
    declined: list(o.declined).filter(p => !trusted.includes(p)),
    ...(typeof at === 'number' && Number.isFinite(at) ? { migratedAt: at } : {}),
  }
}
/** The record with `prefix` confirmed (yes) or refused (no). */
export function withAnswer(r: TrustRecord, prefix: string, yes: boolean): TrustRecord {
  const trusted = r.trusted.filter(p => p !== prefix)
  const declined = r.declined.filter(p => p !== prefix)
  const kept = r.migratedAt !== undefined ? { migratedAt: r.migratedAt } : {}
  return trustOf(
    yes ? { trusted: [prefix, ...trusted], declined, ...kept } : { trusted, declined: [prefix, ...declined], ...kept },
  )
}
/** The server's name in a prefix (`mcp__dashera__` → `dashera`). */
export const serverOf = (prefix: string) => prefix.replace(/^mcp__/, '').replace(/__$/, '')
/**
 * The connectors to check through: the Dashera connectors (wake_status
 * beside check_in or advance_cursor) the owner confirmed.
 */
export function checkedConnectors(connectors: ReadonlySet<string>, r: TrustRecord): Set<string> {
  return new Set([...connectors].filter(p => r.trusted.includes(p)))
}
/** Dashera connectors in this session the owner has neither confirmed nor refused. */
export function unconfirmed(connectors: ReadonlySet<string>, r: TrustRecord): string[] {
  return [...connectors].filter(p => !r.trusted.includes(p) && !r.declined.includes(p))
}
/** The question for one connector. Only the server's name, never its own description. */
export function confirmQuestion(prefix: string): string {
  return `Is the MCP server "${serverOf(prefix)}" your Dashera connector? Live on Dashera checks only the connector you confirm, and its answers can start turns in your conversations. A claude.ai connector shows here as an id.`
}
export const CONFIRM_YES = 'Yes, it is Dashera'
export const CONFIRM_NO = 'No'

/** What the fill needs to know of this conversation's live session (0.3.9). */
export type LiveSession = {
  code: string | null
  /** The `mcp__<server>__` prefix of the wake_status tool whose answer gave the code. */
  prefix: string | null
  connected: boolean
  connectors: ReadonlySet<string>
}

/**
 * Whether a write call gets this conversation's code (0.3.9): a listed
 * write tool of the very connector whose check gave the code, that
 * connector recognised as Dashera, the conversation connected, and no
 * `session` in the call.
 */
export function fillsWriteSession(tool: string, args: Record<string, unknown>, live: LiveSession): boolean {
  if (!live.code || !live.prefix || !live.connected || !live.connectors.has(live.prefix)) return false
  if ('session' in args && args.session !== undefined) return false
  const s = splitMcpName(tool)
  if (!s || s.prefix !== live.prefix) return false
  return SESSION_WRITE_TOOLS.has(s.tool) && !NEVER_FILL.has(s.tool)
}

/**
 * A refusal of the `session` argument itself, before the call ran (0.3.9):
 * a cached schema's "unexpected parameter `session`", a validator's
 * "unrecognized key", or Dashera's unknown_argument naming session. Only
 * then is a write sent again as written; any other error stands.
 */
export function refusedSessionArg(r: { deny?: string; isError?: boolean; text?: string }): boolean {
  const failed = r.deny !== undefined || r.isError === true
  const t = r.deny ?? r.text ?? ''
  return (
    failed &&
    /\bsession\b/i.test(t) &&
    /(unexpected|unrecogni[sz]ed|unknown|additional)[ _-]?(parameters?|arguments?|propert|keys?|fields?)/i.test(t)
  )
}

/** sessionWarning's code in a Dashera answer (0.3.9), or null. Nothing else of it is read. */
export function sessionWarningCode(text: string | undefined): string | null {
  if (!text || !text.includes('sessionWarning')) return null
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const w = (JSON.parse(text.slice(start, end + 1)) as { sessionWarning?: { code?: unknown } }).sessionWarning
      if (w && typeof w === 'object') {
        return typeof w.code === 'string' && /^[a-z_]{1,40}$/.test(w.code) ? w.code : 'unknown'
      }
    } catch {
      // Not one JSON object: look for the field itself.
    }
  }
  const m = /"sessionWarning"\s*:\s*\{\s*"code"\s*:\s*"([a-z_]{1,40})"/.exec(text)
  return m ? m[1]! : /"sessionWarning"\s*:\s*\{/.test(text) ? 'unknown' : null
}
/** What the status line says, once per conversation, when a write lost its session credit. */
export const SESSION_WARNING_NOTE = 'Dashera: a write was saved without session credit'

// A chat app whose cached tool list predates `session` refuses the extra
// argument before the call runs.
export function refusedSession(r: { isError?: boolean; text?: string }): boolean {
  const t = r.text ?? ''
  return r.isError === true && /session/i.test(t) && /unexpected|unrecognized|not allowed|additional|invalid/i.test(t)
}

// Whether to stop sending where this check runs (sessionId, machine, app,
// folder). Only when the connector refused those fields outright (an app
// whose cached tool list predates them) and a plain check then worked.
// A check that merely failed (a deploy restarting the server, a timeout)
// never drops them: without the sessionId Dashera can't tell this
// conversation from the agent's others and wakes it for all of their work
// (HG, 6 Nov 2026: every live session woken for every item after a deploy).
export function dropWhereAfter(first: Reply, plain: Reply): boolean {
  if (plain.failed || !plain.text) return false
  return first.failed && /session|machine|folder|version|title|\bapp\b/i.test(first.text ?? '') &&
    /unexpected|unrecognized|not allowed|additional|invalid|unknown/i.test(first.text ?? '')
}

// Every Dashera wake tool, the one that last answered first, then those that
// say Dashera, then any other.
export function wakeTools<T extends { name: string; description: string }>(
  tools: readonly T[],
  lastGood?: string,
): T[] {
  const rank = (t: T) =>
    t.name === lastGood ? 0 : /dashera/i.test(t.description + t.name) ? 1 : 2
  return tools.filter(t => isWakeTool(t.name)).sort((a, b) => rank(a) - rank(b))
}

/** A stood-down copy asks this often in case the keeper went away (0.3.5). */
export const STAND_DOWN_RECHECK_MS = 10 * 60_000
/** The one line a copy that stands down shows (0.3.5). */
export const STAND_DOWN_STATUS =
  'Live on Dashera: standing down (another copy of the plugin checks for this conversation)'
// ---- One live copy per conversation (0.3.8) ----
/** The lease: which copy checks for this session. Session-scoped, never across conversations. */
const LEASE = { plugin: 'dashera', key: 'liveCopy' } as const
/** A fork or /clear heard at SessionStart, kept across reloads (6811cc2e point 4). */
const NEW_CONVERSATION = { plugin: 'dashera', key: 'newConversation' } as const
/** Another copy's lease renewed less than this long ago: this copy doesn't check. */
export const LEASE_FRESH_MS = POLL_MS
/** A lease not renewed for more than this long is taken over. */
export const LEASE_STALE_MS = 2 * POLL_MS
/** What a copy that waits for the lease shows. */
export const OTHER_COPY_STATUS = 'Live on Dashera: another copy is active'
/** What a copy shows while a newer copy holds the conversation (0.3.16). */
export const NEWER_COPY_STATUS =
  'Live on Dashera: a newer copy of the plugin is active (remove this one)'
/** What a copy whose prompts don't enter shows while it waits. */
export const BROKEN_STATUS = 'Live on Dashera: prompts from this copy are not entering (handing over)'
/** How long a prompt's submit result stays on the status line. */
export const SUBMIT_SHOWN_MS = 60_000
/** This many dropped prompts in a row mean this copy can't deliver. */
export const DROPS_BROKEN = 2
/** What became of a prompt, as the engine answered its submit. */
export type DeliveryResult = 'entered' | 'dropped' | 'queued'
/** Whether this Dashera takes the delivery report (0.3.8; its tool list says so). */
export const takesDeliveryResult = (t: { description: string }) => /deliveryResult/.test(t.description)
// ---- Push, not pull (0.3.11, 8 Dec 2026) ----
// A Dashera whose wake_status takes waitSeconds holds an idle check open
// until something for this agent changes (or the wait runs out) and says
// push: true; the plugin then asks again at once. So an idle session holds
// one open call instead of checking every POLL_MS, and a wake-up comes the
// moment its item lands. A Dashera that answers without holding (no push)
// is checked every POLL_MS as before; that is also the backoff after a
// failed call. While a turn runs the checks stay plain, so the turn report
// goes as before.
/** How long Dashera may hold an idle check (under the edge's 100 s cut). */
export const WAIT_SECONDS = 50
/** A held check that never answers is given up after this long. */
export const WAIT_TIMEOUT_MS = 65_000
/**
 * A check still running after this long is stuck (0.3.21, Dashera task
 * 02d32084, part 5): a session whose MCP server kept reconnecting lost its
 * heartbeat for good, every later tick returning at once behind it. It is
 * replaced, and nothing it does afterwards is applied.
 */
export const STUCK_CHECK_MS = WAIT_TIMEOUT_MS + 30_000
/** Whether a check that started at `since` counts as stuck at `now`. */
export const checkIsStuck = (since: number, now: number) => now - since >= STUCK_CHECK_MS
/** How long the tool list may take before this tick uses the last one. */
export const TOOL_LIST_TIMEOUT_MS = 10_000
/** How long the burst's clock read may take before the check's start stands in. */
export const CLOCK_READ_MS = 2_000
/** Held checks start at least this far apart (at most 12 a minute). */
export const PUSH_MIN_GAP_MS = 5_000
/**
 * Whether to ask this Dashera to hold a check (0.3.14): always, unless this
 * connection refused waitSeconds. The tool description can't tell: Claude
 * Code keeps the list it read when the connection opened and doesn't
 * re-read it on list_changed, and some connections were given a short
 * description that names no fields at all (8 Dec 2026: the Mac Studio's
 * listed none, though its schema had contextTokens). A plugin can't see the
 * input schema. A Dashera that can't hold answers at once without push:
 * true, and the plugin checks every POLL_MS as before.
 */
export const takesWait = (_t: { description: string }, refused = false) => !refused
/** Whether a failed check refused waitSeconds or knownMarker itself (an app or server that doesn't know it). */
export function refusedWait(r: { failed: boolean; text?: string }): boolean {
  const t = r.text ?? ''
  return (
    r.failed &&
    /\b(waitSeconds|knownMarker)\b/.test(t) &&
    /(unexpected|unrecogni[sz]ed|unknown|additional|not allowed|invalid)/i.test(t)
  )
}
export const takesDeliveryBroken = (t: { description: string }) => /deliveryBroken/.test(t.description)

/** A lease nobody holds (written when a copy gives it up). */
export const RELEASED: LiveCopyLease = { instance: '', startedAt: 0, renewedAt: 0 }

/** Whether copy a wins over copy b when both come up together: earlier start, then lower id. */
export function firstUp(a: { startedAt: number; instance: string }, b: { startedAt: number; instance: string }): boolean {
  if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt
  return a.instance < b.instance
}

/**
 * What a copy does with the lease before a check: "hold" (its own), "take"
 * (nobody's, stale, or held by a copy that came up together with this one
 * and loses the tie-break), or "wait" (another copy holds it). A copy whose
 * prompts don't enter never takes a lease another copy holds.
 */
export function leaseStep(
  lease: LiveCopyLease | undefined,
  me: { instance: string; startedAt: number; version?: string },
  now: number,
  broken = false,
): 'hold' | 'take' | 'wait' {
  if (!lease || !lease.instance) return 'take'
  if (lease.instance === me.instance) return 'hold'
  // The newest version keeps the conversation (0.3.15): a newer copy takes
  // a fresh lease from an older one (one before 0.3.15 writes no version).
  // A copy that finds a newer one holding it waits while that lease is
  // fresh and takes it once it is stale (0.3.16), so wakes never stop if
  // the newer copy breaks or goes.
  if (me.version) {
    const v = compareVersions(me.version, lease.version)
    if (v > 0 && !broken) return 'take'
    if (v < 0) return now - lease.renewedAt <= LEASE_STALE_MS ? 'wait' : 'take'
  }
  if (now - lease.renewedAt > LEASE_STALE_MS) return 'take'
  const together = Math.abs(lease.startedAt - me.startedAt) < LEASE_FRESH_MS
  if (!broken && together && firstUp(me, lease)) return 'take'
  return 'wait'
}

/** The model's own calls that mean it is connecting this conversation (0.3.5). */
export const isConnectTool = (name: string) =>
  /^mcp__.+__(wake_status|name_my_session|live_session)$/.test(name)
/** A not-connected note that the app turned away is offered at most this often. */
export const NOT_CONNECTED_TRIES = 3

/**
 * The note an unconnected conversation's agent gets once (0.3.5): a fixed
 * template; only a code in Dashera's form (S- and 6 hex digits) varies.
 * `full`: Dashera left the session out because its owner's live sessions
 * are all in use.
 */
export function notConnectedNote(code: unknown, full = false): string | null {
  const c = safeSessionCode(code)
  if (!c) return null
  if (full) {
    return `Live on Dashera note: the Dashera plugin checks for wake-ups in this conversation as session ${c}. Dashera left that session unconnected because its owner's live sessions are all in use, so nothing in Dashera wakes this conversation; it connects by itself once one of them ends (End live session on the agent's card in Dashera).`
  }
  return `Live on Dashera note: the Dashera plugin checks for wake-ups in this conversation as session ${c}, and that session isn't connected, so nothing in Dashera wakes this conversation yet. name_my_session with session "${c}" and this conversation's title as name connects it; the plugin fills in that session code when session is left out.`
}

/** The one turn that asks the person for the rule; nothing changes without their yes. */
export function ruleRequest(tool: string, reason: string): string {
  return `Live on Dashera can't check for new work in this conversation: ${reason}. Ask the person you work with, once and in plain words, whether to add "${tool}" to "permissions" > "allow" in ~/.claude/settings.json. It lets only that yes/no check through, nothing else. Change the file only after they say yes, keep it valid JSON, and tell them it takes effect within 30 seconds with no restart. If they say no, drop it; they can switch this conversation out of auto mode instead.`
}

type Answer = {
  pending?: boolean
  marker?: string | null
  // Where something waits, by name: shown nowhere and never put in the
  // prompt (0.3.4). organizationIds is what the prompt carries.
  organizations?: string[]
  organizationIds?: string[]
  // A newer session of this agent is live; this one isn't woken.
  standingBy?: boolean
  // This session's code and name, for the agent to pass as session.
  session?: { code: string; name: string | null }
  // False: this conversation isn't connected yet (opt-in, 5 Nov 2026).
  connected?: boolean
  // The session's name in Dashera and who set it: "owner" after Rename on
  // its card (then this conversation takes it), "title" when it follows this
  // conversation's title, "agent" after name_my_session (0.2.14).
  name?: string | null
  nameSource?: 'agent' | 'owner' | 'title' | null
  // This conversation's live session was ended on purpose (0.2.15): stop
  // checking until the next prompt here.
  ended?: { at: string; by: 'session' | 'owner' } | null
  // Left unconnected because the owner's live sessions are full (only read
  // as present or not; its text never reaches a prompt).
  refused?: string
  // Another copy of the plugin checks for this conversation and is the one
  // woken (0.3.5): this copy stops its checks.
  standDown?: boolean
  /** What this Dashera takes beyond the fields its tool list names (0.3.22). */
  accepts?: unknown
  // True when Dashera held this call until something changed or the wait
  // ran out (push, 0.3.11): the next check goes again at once.
  push?: boolean
}

/** The status line for an ended session (0.2.15). */
export const ENDED_STATUS = 'Dashera: live session ended (paste the connect prompt to connect it again)'
type Reply = { text: string | undefined; failed: boolean }

export function blockedReason(text: string | undefined): string {
  const t = text ?? ''
  if (/auto mode/i.test(t)) return 'auto mode refused the check'
  if (/permission|denied|not allowed/i.test(t)) return 'a permission rule refused the check'
  return 'the connector refused the check'
}

function parse(text: string | undefined): Answer | null {
  if (!text) return null
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const a = JSON.parse(text.slice(start, end + 1)) as Answer
    return typeof a.pending === 'boolean' ? a : null
  } catch {
    return null
  }
}

export const register: Register = on => {
  let lastMarker: string | null = null
  let lastWakeAt = Number.NEGATIVE_INFINITY
  let polling = false
  // When the running check started, and which one it is (0.3.21): a stuck
  // one is replaced, and what it answers later is dropped (pollGen moved on).
  let pollingSince = 0
  let pollGen = 0
  // The last tool list read, for a tick whose read doesn't answer.
  let lastTools: Awaited<ReturnType<EngineInterface['tool']['list']>> | null = null
  // A held check is open now (push, 0.3.11).
  let holding = false
  // This connection refused waitSeconds (0.3.14): plain checks from then on.
  let waitRefused = false
  // The Dashera tools whose last answer listed the waiting label under
  // `accepts` (0.3.22). Empty until an answer says so; an answer without it
  // takes the tool off again.
  const waitingTaken = new Set<string>()
  // The last check was held by Dashera: the next goes at once.
  let pushed = false
  // The pending marker this copy last saw: Dashera holds a check while it
  // is still the newest (push, 0.3.12).
  let knownMarker: string | null = null
  // When this tick started, so back-to-back held checks are never closer
  // than PUSH_MIN_GAP_MS, even from a Dashera that answers them at once.
  let tickAt = 0
  // The next held check, once scheduled: one chain of held checks at a time.
  let nextHeld: Timer | null = null
  let lastGood: string | undefined
  let askedForRule = false
  // Debounce (0.3.2): a burst under way, its newest marker, the
  // organizations it touched, and whether the last answer still had work.
  let burst = false
  let burstMarker: string | null = null
  const burstOrgs: string[] = []
  let stillPending = false
  let sessionCode: string | null = null
  // Filling session on writes (0.3.9): the prefix of the connector whose
  // check gave the code, whether that check said connected, the Dashera
  // connectors the tool list shows, whether a sessionWarning was shown in
  // this conversation, and how to show it (set at session.start).
  let codePrefix: string | null = null
  let codeConnected = false
  let connectors: ReadonlySet<string> = new Set()
  // The confirmed connector (0.3.17): the store's record as last read, the
  // whether this session is
  // interactive (someone could answer a dialog), whether a dialog is open,
  // and whether one was dismissed here (then only the command asks again).
  let trust: TrustRecord = { trusted: [], declined: [] }
  let interactive = false
  let confirming = false
  let confirmDismissed = false
  // Set at session.start: asks about connectors (force: the command asked).
  let confirmConnectors: ((pending: string[], force?: boolean) => Promise<void>) | null = null
  let sessionWarned = false
  let showWarning: ((note: string) => void) | null = null
  // Rename sync (0.2.14): this conversation's title as its transcript last
  // said, the title last sent to Dashera, and a name the owner gave the
  // session in Dashera, waiting to go on this conversation.
  let title: string | null = null
  let lastSentTitle: string | null = null
  let pendingTitle: string | null = null
  // Ended (0.2.15): no checks until a prompt arrives in this conversation.
  let endedPause = false
  // Continuity (0.3.0): the id this conversation last checked in under while
  // connected; the one to send as previousSessionId, and since when; how the
  // last session ended (a /clear carries nothing over); a resume at start.
  let connectedId: string | null = null
  let previousId: string | null = null
  let previousSince = 0
  let endedBy: string | null = null
  // A fork or a /clear heard in this process (0.3.22, Gipity 318455a0): the
  // id the new conversation runs under, or null when the event named none
  // (then the next change of id is it). Nothing is carried into that id.
  let startedNew: { sessionId: string | null } | null = null
  // A resume in a new process (0.3.1): its transcript, read once for the
  // ids it continues. From 0.3.18 every load reads it once, resumed or not:
  // a plugin that loads after the engine's SessionStart never hears
  // "resume", and the conversation came back under a new, unnamed code
  // (Dashera task 02d32084). Only this conversation's own transcript counts.
  let resumed = true
  let resumedTranscript: string | null = null
  // Checks held back so far while that transcript was still being looked for.
  let resumeLooks = 0
  // This copy of the plugin (0.3.1): Dashera wakes only the newest copy.
  // Its kind goes in front once its folder is known (0.3.15).
  let instance = newInstanceId()
  let kindSet = false
  // A newer copy holds the lease right now (0.3.16): this one waits and
  // says so; it takes the lease again if that copy's lease goes stale.
  let newerHolds = false
  // One live copy per conversation (0.3.8): when this copy came up; this
  // load's interval and timers, ended at session.end; and the delivery
  // report: the latest prompt's result until a check carries it, drops in a
  // row, and whether this copy gave up the lease for them (and since when).
  let startedAt = 0
  let interval: Timer | null = null
  let endChecks: ((release: boolean) => Promise<void>) | null = null
  let deliveryPending: DeliveryResult | null = null
  let drops = 0
  let broken = false
  let brokenAt = 0
  // Not-connected note (0.3.5): the model called a connect tool itself since
  // the last note; the conversations already told; tries per conversation;
  // and whether this copy is calling wake_status itself right now.
  let engaged = false
  const notedFor = new Set<string>()
  const noteTries = new Map<string, number>()
  let selfCalls = 0
  // Delivery (0.3.3): the main loop's turns running now and since when; a
  // wake-up whose wait ended and that hasn't entered yet; when a dropped one
  // may be asked again; and the check to run when a turn ends.
  const running = new Set<string>()
  let runningSince = 0
  let due: { marker: string; orgs: string[] } | null = null
  let delivering = false
  let retryAt = Number.NEGATIVE_INFINITY
  let checkSoon: (() => void) | null = null
  // The session's permission mode (0.3.19), from the latest prompt or start.
  let permissionMode: string | null = null
  // Turn report (0.3.6): the turnStartedAt Dashera last got; the marker of a
  // wake-up whose prompt entered, until a check carries it; and one whose
  // submit didn't answer in time, which enters with the next turn.
  let turnSent: string | null = null
  let deliveredPending: string | null = null
  let queuedMarker: string | null = null
  // The text of that queued wake-up, to know its turn when it starts (0.3.20).
  let queuedText: string | null = null
  // A wake-up's submit that hasn't answered yet, and whether a turn with its
  // own text started meanwhile (0.3.20): another turn starting during the
  // wait is not the wake-up's.
  let submitting: { text: string; started: boolean } | null = null
  // Activity (0.3.7): the label of the main loop's latest tool call in the
  // running turn and when it was made (never anything else of the call), and
  // the prefixes of the Dashera connectors this copy checks through.
  let activity: { label: ActivityLabel; at: number } | null = null
  // A prompt reached this conversation (0.3.22): a spare process has none.
  let promptSeen = false
  const dasheraPrefixes = new Set<string>()
  // Tool calls in flight (0.3.18): the main loop's calls that started and
  // haven't answered yet, by a number of our own, with when each started.
  // Times only: never the tool, its inputs or its output.
  const toolsInFlight = new Map<number, number>()
  let toolSeq = 0
  // Read at a time: the oldest one still under the 2 hours keeps the turn
  // running; one past it is only said (review 84262015).
  const toolsAt = (now: number) => toolsInFlightAt(toolsInFlight.values(), runningSince, now)
  // The main loop's last sign of life (0.3.8): its turn's start or its
  // latest tool call, whichever is later.
  const lastSign = () => Math.max(runningSince, activity?.at ?? Number.NEGATIVE_INFINITY)
  // When the current wait on its person began; only while the label says so.
  let waitingBegan = 0
  const waitingSince = () => (activity?.label === WAITING_LABEL ? waitingBegan : null)
  const turnLive = (now: number) =>
    turnIsLive(running.size > 0, runningSince, lastSign(), now, toolsAt(now).live, waitingSince())
  // A turn that never ran or never reported its end: forgotten. Its calls
  // that haven't answered stay noted (review 84262015): each leaves when it
  // answers, and until then one past the 2 hours is still said.
  const clearStaleTurn = () => {
    running.clear()
    activity = null
  }

  // The owner renamed the session in Dashera: the conversation takes that
  // name at the next prompt Claude Code allows a title on (a wake-up's
  // prompt counts). The title read from the transcript later confirms it.
  const followDashera = <R extends { sessionTitle?: string }>(r: R): R => {
    if (!pendingTitle) return r
    const name = pendingTitle
    pendingTitle = null
    title = name
    return { ...r, sessionTitle: name }
  }
  on('classic.UserPromptSubmit', async ($, e, next) => {
    // A prompt here (the connect prompt, say) may connect it again: check.
    endedPause = false
    permissionMode = permissionModeOf(e) ?? permissionMode
    promptSeen = true
    return followDashera(await next(e))
  }).catch(
    ($, e, next) => next(e),
  )
  // The session's own turns (0.3.3): a wake-up waits for the main loop to be
  // idle. A subagent's run is part of a turn the main loop already holds.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      promptSeen = true
      if (submitting && e.text.trim() === submitting.text.trim()) submitting.started = true
      const now = await $.clock.now()
      // A new turn after an idle gap (0.3.8): the turns still open from
      // before it never reported their end, so they are over.
      if (running.size > 0 && !running.has(e.turnId) && !turnLive(now)) clearStaleTurn()
      if (running.size === 0) {
        runningSince = now
        activity = null
        // A wake-up that waited in the engine's queue enters with this turn,
        // and only when this turn's prompt is that wake-up's own text
        // (0.3.20): another plugin's prompt, or the person's, can start the
        // first turn after it.
        if (queuedMarker && queuedText !== null && e.text.trim() === queuedText.trim()) {
          deliveredPending = queuedMarker
          queuedMarker = null
          queuedText = null
        }
      }
      running.add(e.turnId)
    }
    return next(e)
  }).catch(($, e, next) => next(e))
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && running.delete(e.turnId) && running.size === 0) {
      // The turn ended: its activity goes with it (0.3.7), and so do its
      // tool calls (0.3.18).
      activity = null
      toolsInFlight.clear()
      // Idle again: check now rather than at the next tick.
      checkSoon?.()
    }
    return next(e)
  }).catch(($, e, next) => next(e))
  // Waiting on its person (0.3.22, Dashera task 02d32084): a permission
  // prompt or a question during a turn shows as "Waiting for you", and the
  // turn going on again replaces it. Only the state, never what is asked.
  on('session.state', async ($, e, next) => {
    if (running.size > 0) {
      try {
        if (e.status === 'waiting') {
          if (activity?.label !== WAITING_LABEL) {
            const now = await $.clock.now()
            activity = { label: WAITING_LABEL, at: now }
            waitingBegan = now
          }
        } else if (activity?.label === WAITING_LABEL) {
          activity = { label: 'Working', at: await $.clock.now() }
        }
      } catch {
        // No label this time.
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))
  on('classic.SessionStart', async ($, e, next) => {
    // A resumed conversation (continuity): it may go on under a new id.
    // Only a resume: a compact keeps the id, a fork is a new conversation.
    const c = e as { source?: string; transcript_path?: string }
    permissionMode = permissionModeOf(e) ?? permissionMode
    if (c.source === 'resume') {
      resumed = true
      // A resume goes on with its conversation, whatever was forked before.
      startedNew = null
      if (typeof c.transcript_path === 'string' && c.transcript_path) resumedTranscript = c.transcript_path
    } else if (c.source && c.source !== 'startup') {
      // A fork or a /clear is a new conversation, whatever its transcript
      // holds (0.3.18 reads it by default): nothing carried over. Kept in
      // the session's state, so a reload that hears no SessionStart knows.
      resumed = false
      const sid = (e as { session_id?: unknown }).session_id
      const mark = { sessionId: typeof sid === 'string' && sid ? sid : null, at: Date.now() }
      // Known to this process at once: the id may change before the state
      // below is written, and a check then must not name the parent.
      startedNew = { sessionId: mark.sessionId }
      await Promise.race([
        $.state.set(NEW_CONVERSATION, mark).catch(() => undefined),
        new Promise(r => $.clock.after(2000, () => r(undefined))),
      ])
    }
    return followDashera(await next(e))
  }).catch(($, e, next) => next(e))
  // The session this process ran ends: a /clear starts a new conversation
  // (nothing carried over); a resume goes on under another id.
  on('session.end', async ($, e, next) => {
    endedBy = (e as { reason?: string }).reason ?? null
    if (endedBy === 'clear') {
      connectedId = null
      previousId = null
    }
    // The session ends (0.3.8): the interval and every timer end with it,
    // and the lease is given up. Not after a /clear or a resume: the process
    // goes on under another id, and no session.start follows to start again.
    if (endedBy !== 'clear' && endedBy !== 'resume') await endChecks?.(true)
    return next(e)
  }).catch(($, e, next) => next(e))

  // Only this plugin's own yes/no question goes through without a dialog;
  // the model's calls and every other tool are decided as before.
  on('tool.check', async ($, e, next) => {
    if (isWakeTool(e.tool) && next.origin?.plugin === $.plugin.name && onConfirmed(e.tool, connectors)) {
      return { decision: 'allow', reason: 'Live on Dashera check (yes or no only)' }
    }
    return next(e)
  }).catch(($, e, next) =>
    // If this hook ever fails, the usual permission decision stands.
    next(e),
  )

  // A Dashera answer that says a write lost its session credit (0.3.9): on
  // the status line once per conversation. Only the field's presence is
  // read; the result goes back exactly as it came.
  const noteWarning = <R,>(r: R): R => {
    try {
      const text = (r as { text?: unknown }).text
      if (!sessionWarned && typeof text === 'string' && sessionWarningCode(text) && showWarning) {
        sessionWarned = true
        showWarning(SESSION_WARNING_NOTE)
      }
    } catch {
      // Never in the way of the result.
    }
    return r
  }

  // Fill in this session's code on the tools that take it, so the agent
  // needn't remember it. All three are safe to send again (a read, and two
  // writes that only move forward or set a name), so when an old tool list
  // refuses the argument the call goes on as the agent wrote it.
  on('tool.call', async ($, e, next) => {
    const handle = async () => {
      const args = e as unknown as Record<string, unknown>
      // The model connecting this conversation itself (0.3.5); never this
      // plugin's own checks.
      const origin = (next as unknown as { origin?: { plugin?: string } }).origin
      if (isConnectTool(e.tool) && onConfirmed(e.tool, connectors) && selfCalls === 0 && origin?.plugin !== $.plugin.name) {
        engaged = true
      }
      // Activity (0.3.7): the kind of the main loop's latest call in a running
      // turn, as a fixed label; the call's arguments are never read here.
      if (e.agentId === undefined && running.size > 0 && origin?.plugin !== $.plugin.name) {
        try {
          activity = { label: activityLabel(e.tool, dasheraPrefixes), at: await $.clock.now() }
        } catch {
          // No label this time; the call goes on as usual.
        }
      }
      // Dashera writes (0.3.9): this conversation's own code when the call
      // leaves session out. Resent as written only when the field itself was
      // refused before the call ran, so a write never runs twice.
      const live: LiveSession = { code: sessionCode, prefix: codePrefix, connected: codeConnected, connectors }
      if (fillsWriteSession(e.tool, args, live)) {
        const r = await next({ ...e, session: live.code } as typeof e)
        if (refusedSessionArg(r as { deny?: string; isError?: boolean; text?: string })) return noteWarning(await next(e))
        return noteWarning(r)
      }
      if (!sessionCode || !takesSession(e.tool) || !onConfirmed(e.tool, connectors) || typeof args.session === 'string') {
        const prefix = splitMcpName(e.tool)?.prefix
        return prefix && connectors.has(prefix) ? noteWarning(await next(e)) : next(e)
      }
      try {
        const r = await next({ ...e, session: sessionCode } as typeof e)
        if (!('deny' in r && r.deny !== undefined) && !refusedSession(r)) return r
      } catch {
        // Refused before it ran: send it as written below.
      }
      return next(e)
    }
    // Tool in flight (0.3.18): the main loop's own call in a running turn,
    // from now until it answers. Never this plugin's own checks.
    const from = (next as unknown as { origin?: { plugin?: string } }).origin
    if (e.agentId !== undefined || running.size === 0 || from?.plugin === $.plugin.name) return handle()
    let at: number
    try {
      at = await $.clock.now()
    } catch {
      return handle()
    }
    const id = ++toolSeq
    toolsInFlight.set(id, at)
    try {
      return await handle()
    } finally {
      toolsInFlight.delete(id)
    }
  }).catch(($, e, next) => next(e))

  // /dashera-connectors (0.3.17): shows which connectors are confirmed and
  // asks about the rest now; "reset" forgets every answer on this computer.
  on('command.run', { command: 'dashera-connectors' }, async ($, e) => {
    confirmDismissed = false
    if (e.args.trim().toLowerCase() === 'reset') {
      // The migration never runs again after a reset: the marker stays.
      trust = { trusted: [], declined: [], migratedAt: trust.migratedAt ?? (await $.clock.now()) }
      try {
        await $.store.set(TRUST_KEY, trust)
      } catch {
        return { text: 'Live on Dashera: could not reset the confirmed connectors. Try again.' }
      }
      return { text: 'Live on Dashera: every connector answer is forgotten on this computer. It asks again at the next check.' }
    }
    try {
      trust = trustOf(await $.store.get(TRUST_KEY))
    } catch {
      // Keep the last record.
    }
    const offered = dasheraConnectors((await $.tool.list()).map(t => t.name))
    const ask = [...offered].filter(p => !trust.trusted.includes(p))
    const names = (l: string[]) => (l.length ? l.map(serverOf).join(', ') : 'none')
    void confirmConnectors?.(ask, true)
    return {
      text: [
        `Live on Dashera checks through: ${names(trust.trusted)}.`,
        `Refused: ${names(trust.declined)}.`,
        ask.length ? `Asking now about: ${names(ask)}.` : 'No other connector in this session offers Dashera\'s tools.',
      ].join(' '),
    }
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // Another start in this load (0.3.8): the interval already runs; never a
    // second one beside it.
    if (interval) return started
    // Someone at the keyboard can answer the connector dialog (0.3.17).
    interactive = (e as { isInteractive?: boolean }).isInteractive !== false
    void Promise.resolve()
      .then(() =>
        $.command.register({
          name: 'dashera-connectors',
          description: 'Live on Dashera: confirm which MCP connector is Dashera, or start over with "reset"',
        }),
      )
      .catch(() => undefined)
    startedAt = await $.clock.now()
    if (!kindSet) {
      kindSet = true
      let root: string | null = null
      try {
        root = $.plugin.root
      } catch {
        root = null
      }
      instance = `${copyKindPrefix(root)}${instance}`
    }
    const timers = new Set<Timer>()
    const after = (ms: number, fn: () => void) => {
      const t: Timer = $.clock.after(ms, () => {
        timers.delete(t)
        fn()
      })
      timers.add(t)
      return t
    }
    // A burst's timer from an earlier start may be gone: start clean (a
    // late one still wakes at most once per marker).
    burst = false
    due = null
    // Where this session runs, for the agent's card in Dashera: the
    // computer, the app and the folder. Never content. Gathered in the
    // background with a time limit each, so nothing here can ever hold up
    // the checks (a host command can wait on the app indefinitely).
    const where: Record<string, string> = {}
    const surface = (e as { surface?: string }).surface
    // The plugin's own version goes with every check (0.2.15).
    where.version = PLUGIN_VERSION
    where.app =
      surface === 'desktop'
        ? 'Claude app'
        : surface === 'vscode'
          ? 'VS Code'
          : surface === 'mobile'
            ? 'Claude mobile'
            : 'Claude Code'
    const within = <T,>(p: Promise<T>, ms: number): Promise<T | undefined> =>
      Promise.race([
        p.catch(() => undefined),
        new Promise<undefined>(r => {
          $.clock.after(ms, () => r(undefined))
        }),
      ])
    // For the transcript's path (rename sync): the whole working folder
    // and the home folder. Neither is sent anywhere.
    // The folder the start-up event names stands in until the session's own
    // answer arrives (Gipity 318455a0): a spare window whose folder is never
    // answered is still known as one. Like the answer, it is never sent.
    const startCwd = (e as { cwd?: unknown }).cwd
    let cwdFull: string | null = typeof startCwd === 'string' && startCwd ? startCwd : null
    let home: string | null = null
    const gather = async () => {
      const id = await within($.session.id(), 3000)
      if (id) where.sessionId = id
      const cwd = await within($.session.cwd(), 3000)
      if (cwd) {
        cwdFull = cwd
        where.folder = cwd.split('/').filter(Boolean).pop() ?? cwd
      }
      home ??= (await within($.env.get('HOME'), 2000)) ?? null
      // A cloud session runs in a fresh container whose hostname means
      // nothing to its owner ("vm", HG 2 Nov 2026): say it's the cloud.
      const remote = await within(
        $.process.run(['printenv', 'CLAUDE_CODE_REMOTE'], { timeoutMs: 2000 }),
        3000,
      )
      if (remote && remote.exitCode === 0 && remote.stdout.trim() === 'true') {
        where.machine = 'Cloud'
        return
      }
      for (const argv of [
        ['scutil', '--get', 'ComputerName'],
        ['hostname', '-s'],
      ]) {
        const r = await within($.process.run(argv, { timeoutMs: 2000 }), 3000)
        if (r && r.exitCode === 0 && r.stdout.trim()) {
          const name = r.stdout.trim().slice(0, 80)
          where.machine = argv[0] === 'hostname' && name === 'vm' ? 'Cloud' : name
          break
        }
      }
    }
    // On the plugin's own timer, after the start-up step has finished.
    after(1000, () => void gather())
    // Rename sync: the transcript file, found once (it appears with the
    // first message), and its tail read at most every TITLE_REFRESH_MS.
    let transcript: string | null = null
    // The conversation id that path was found for: a path is used again only
    // for its own id, so it is never looked for twice (Gipity b0b68d61).
    let transcriptFor: string | null = null
    let titleReadAt = Number.NEGATIVE_INFINITY
    // Where the look through the project folders goes on from (0.3.22,
    // Gipity 318455a0): the folder last looked in, and for which id. A look
    // that ran out of its allowance, or was replaced, is taken up there the
    // next time, so a long list is got through and never begun again.
    let scanAfter: string | null = null
    let scanFor: string | null = null
    // `mine` is the check this look belongs to: once that check is replaced
    // the look stops, so two never go through the folders together.
    // `done` is false only for a look cut short: it ran out of its allowance
    // or its check was replaced. Anything else that finds nothing is a miss,
    // as it always was (no home folder known, a list that gave no answer).
    const lookForTranscript = async (
      mine: () => boolean = () => true,
    ): Promise<{ path: string | null; done: boolean }> => {
      if (!where.sessionId || !cwdFull || !home) return { path: null, done: true }
      const id = where.sessionId
      if (transcript && transcriptFor === id) return { path: transcript, done: true }
      const found = (path: string) => {
        transcript = path
        transcriptFor = id
        scanAfter = null
        return { path, done: true }
      }
      const expected = transcriptPath(home, cwdFull, id)
      if (await within($.fs.exists(expected), 2000)) return found(expected)
      if (!mine()) return { path: null, done: false }
      // Another folder spelling (a link, another version): look for the
      // file by this conversation's id under ~/.claude/projects.
      const root = `${home}/.claude/projects`
      const listed = await within($.fs.list(root), 3000)
      if (!mine()) return { path: null, done: false }
      const names = (listed ?? [])
        .filter(d => d.kind === 'dir')
        .map(d => d.name)
        .sort()
      if (scanFor !== id) {
        scanFor = id
        scanAfter = null
      }
      // Taken up after the folder last looked in and round to it again, so
      // a look that gets to the end has asked every folder.
      const order = scanOrder(names, scanAfter)
      let slow = 0
      for (const name of order) {
        if (!mine()) return { path: null, done: false }
        const there = await within($.fs.exists(`${root}/${name}/${id}.jsonl`), 1000)
        if (!mine()) return { path: null, done: false }
        scanAfter = name
        if (there) return found(`${root}/${name}/${id}.jsonl`)
        // No answer in time: only so many of those in one look.
        if (there === undefined && ++slow >= SCAN_SLOW_MAX) return { path: null, done: false }
      }
      scanAfter = null
      return { path: null, done: true }
    }
    const findTranscript = async (mine?: () => boolean): Promise<string | null> => (await lookForTranscript(mine)).path
    const readTitle = async () => {
      if (!(await findTranscript())) return
      if (!transcript) return
      // Only the end of the file: a transcript can be hundreds of MB.
      const tail = await within(
        $.process.run(['tail', '-c', String(TITLE_TAIL_BYTES), transcript], { timeoutMs: 3000 }),
        4000,
      )
      let text = tail && tail.exitCode === 0 ? tail.stdout : null
      if (text === null) {
        // No tail command (Windows): the whole file, while it is small.
        const stat = await within($.fs.stat(transcript), 2000)
        if (stat && stat.kind === 'file' && stat.size <= FS_READ_LIMIT) {
          const whole = await within($.fs.read(transcript), 4000)
          if (typeof whole === 'string') text = whole
        }
      }
      if (text === null) return
      const found = lastCustomTitle(text)
      if (found) title = found
    }
    // The status line (0.3.8: with the latest prompt's submit result for
    // SUBMIT_SHOWN_MS, so a copy whose prompts go nowhere shows it).
    let shown: string | null = null
    let submitNote: string | null = null
    let submitClear: Timer | null = null
    const say = (text: string) => {
      shown = text
      void $.ui.status(submitNote ? `${text} · ${submitNote}` : text)
    }
    // The lease's writes; null when $.state can't be read (then this copy
    // checks as it always did).
    const writeLease = async (value: LiveCopyLease, version: number) =>
      within($.state.set(LEASE, value, { ifVersion: version }), 2000)
    // Every prompt's submit result (0.3.8): on the status line, to Dashera
    // with the next check, and DROPS_BROKEN drops in a row give up the lease.
    const recordDelivery = async (result: DeliveryResult, what: string) => {
      deliveryPending = result
      showSubmit(`${what} ${result}`)
      if (result !== 'dropped') {
        drops = 0
        if (result === 'entered') broken = false
        return
      }
      drops += 1
      if (drops < DROPS_BROKEN || broken) return
      broken = true
      brokenAt = await $.clock.now()
      const held = await within($.state.get(LEASE), 2000)
      if (held && held.value?.instance === instance) await writeLease(RELEASED, held.version)
    }
    // A sessionWarning shows like a submit result, for SUBMIT_SHOWN_MS (0.3.9).
    showWarning = note => showSubmit(note)
    const showSubmit = (note: string) => {
      submitNote = note
      say(shown ?? 'Live on Dashera')
      if (submitClear) {
        submitClear.cancel()
        timers.delete(submitClear)
      }
      submitClear = after(SUBMIT_SHOWN_MS, () => {
        submitNote = null
        submitClear = null
        if (shown) say(shown)
      })
    }
    // The burst's wait ended: one wake-up for all of it, unless the work was
    // handled meanwhile or the session ended.
    const wakeForBurst = async () => {
      burst = false
      const orgs = burstOrgs.splice(0)
      if (!stillPending || endedPause || !burstMarker || burstMarker === lastMarker) return
      // Due until its prompt enters (0.3.3); a newer burst takes its place
      // and keeps the organizations both touched.
      const all = [...(due?.orgs ?? [])]
      for (const o of orgs) if (!all.includes(o)) all.push(o)
      due = { marker: burstMarker, orgs: all }
      await deliver()
    }
    // A due wake-up starts its turn now, unless the session is running one
    // of its own (then the first idle check sends it), or the engine dropped
    // it a moment ago. Delivered only when the prompt entered.
    const deliver = async () => {
      if (!due || delivering || endedPause || !stillPending) return
      const now = await $.clock.now()
      if (turnLive(now)) return
      if (now < retryAt) return
      // A turn is open but shows no life (0.3.8): forget it and deliver. The
      // engine may still be running it (one long command); then it queues
      // the prompt behind it, and it counts as delivered at the next turn.
      const pastStale = running.size > 0
      if (pastStale) {
        clearStaleTurn()
        showSubmit(STUCK_NOTE)
      }
      const d = due
      delivering = true
      try {
        const text = wakePrompt(d.orgs, lastGood ? mcpPrefix(lastGood) : null)
        const sent = (submitting = { text, started: false })
        const answer = await within(
          $.prompt.submit({ text }).then(
            r => ('drop' in r && r.drop !== undefined ? 'dropped' : 'entered'),
            () => 'dropped' as const,
          ),
          SUBMIT_ANSWER_MS,
        )
        // What became of it, on the status line and to Dashera (0.3.8).
        await recordDelivery(answer ?? 'queued', pastStale ? 'a turn looked stuck; wake-up' : 'wake-up')
        // No answer in time: it waits in the engine's queue, which runs it
        // once the session is idle.
        if (answer === 'dropped') {
          retryAt = (await $.clock.now()) + RETRY_DROPPED_MS
          return
        }
        // Entered: the next check tells Dashera (0.3.6). Queued: it enters
        // with the next turn, and is told then (a turn that started while
        // the submit was answering is that turn).
        // Past a stale turn, "entered" may mean queued behind it: delivered
        // only once a turn of its own has started.
        // Its own turn started while the submit was answering: only a turn
        // whose prompt is this wake-up's text, never one that merely began.
        const started = sent.started
        if (started || (answer === 'entered' && !pastStale)) deliveredPending = d.marker
        else {
          queuedMarker = d.marker
          queuedText = text
        }
        lastMarker = d.marker
        lastWakeAt = now
        // A burst that re-raised the same marker while this submit was
        // answering is the same wake-up: done too.
        if (due === d || due?.marker === d.marker) due = null
      } finally {
        submitting = null
        delivering = false
      }
    }
    // Stand-down (0.3.5): whether this copy stands down, and when it asks again.
    let standingDown = false
    let probeAt = Number.NEGATIVE_INFINITY
    let sendWhere = true
    let rememberedAt = Number.NEGATIVE_INFINITY
    let whereDroppedAt = 0
    let waitedForId = 0
    // The lease (0.3.8): true when this copy may check now (it holds the
    // lease, took it, or $.state can't be read); false while another copy
    // holds it, or while this copy hands it over after its prompts dropped.
    const leaseTurn = async (now: number): Promise<boolean> => {
      if (broken && now - brokenAt <= LEASE_STALE_MS) return false
      const held = await within($.state.get(LEASE), 2000)
      if (!held) return true
      const step = leaseStep(held.value, { instance, startedAt, version: PLUGIN_VERSION }, now, broken)
      newerHolds = step === 'wait' && compareVersions(PLUGIN_VERSION, held.value?.version) < 0
      if (step === 'wait') return false
      const w = await writeLease({ instance, startedAt, renewedAt: now, version: PLUGIN_VERSION }, held.version)
      // Another copy wrote first: the next tick reads what stands.
      return !(w && !w.isSet)
    }
    endChecks = async (release: boolean) => {
      interval?.cancel()
      interval = null
      for (const t of timers) t.cancel()
      timers.clear()
      checkSoon = null
      nextHeld = null
      due = null
      if (!release) return
      const held = await within($.state.get(LEASE), 2000)
      if (held && held.value?.instance === instance) await writeLease(RELEASED, held.version)
    }
    // The owner's record of confirmed connectors (0.3.17), read before each
    // check; a read that fails keeps the last one.
    // 'absent': no record was ever written on this computer.
    const readTrust = async (): Promise<'present' | 'absent' | 'failed'> => {
      try {
        const v = await within($.store.get(TRUST_KEY), 2000)
        if (v === undefined || v === null) return 'absent'
        trust = trustOf(v)
        return 'present'
      } catch {
        // Keep the last record.
        return 'failed'
      }
    }
    // The one-time migration (0.3.17): see migrationPick.
    const migrateTrust = async (offered: ReadonlySet<string>) => {
      // A conversation with no Dashera tools (another folder, a connector
      // still connecting) decides nothing: the record stays absent and the
      // next check or conversation tries again.
      if (offered.size === 0) return
      let usedBefore = false
      try {
        const conv = await within($.store.get(CONVERSATIONS_KEY), 2000)
        const legacy = await within($.store.get(LEGACY_CONTINUITY_KEY), 2000)
        usedBefore = (conv !== undefined && conv !== null) || (legacy !== undefined && legacy !== null)
      } catch {
        return
      }
      // Asked again just before writing: another conversation may have
      // written the record meanwhile.
      if ((await readTrust()) !== 'absent') return
      const pick = migrationPick({ recordAbsent: true, usedBefore, offered })
      const now = await $.clock.now()
      trust = pick ? { trusted: [pick], declined: [], migratedAt: now } : { trusted: [], declined: [], migratedAt: now }
      try {
        await within($.store.set(TRUST_KEY, trust), 2000)
      } catch {
        // Kept in memory; written at the next answer.
      }
      if (pick) {
        showSubmit(migratedNote(pick))
        $.ui.log(`Live on Dashera: ${migratedNote(pick)}`)
      }
    }
    // Ask the owner about each unconfirmed connector, one dialog at a time,
    // never during a turn, never where nobody can answer, and not while
    // another conversation on this computer asked within TRUST_ASK_FRESH_MS.
    confirmConnectors = async (pending: string[], force = false) => {
      if (confirming || pending.length === 0) return
      if (!force && (confirmDismissed || !interactive)) return
      const now = await $.clock.now()
      if (!force && turnLive(now)) return
      confirming = true
      try {
        if (!force) {
          const asked = await within($.store.get(TRUST_ASK_KEY), 2000).catch(() => undefined)
          const at = asked && typeof asked === 'object' ? (asked as { at?: unknown }).at : undefined
          if (typeof at === 'number' && now - at >= 0 && now - at < TRUST_ASK_FRESH_MS) return
        }
        await within($.store.set(TRUST_ASK_KEY, { at: now }), 2000)?.catch(() => undefined)
        for (const prefix of pending) {
          let answer: string
          try {
            answer = await $.ui.ask(confirmQuestion(prefix), {
              header: 'Dashera',
              options: [CONFIRM_YES, CONFIRM_NO],
            })
          } catch {
            // Dismissed, or nobody to ask: only the command asks again here.
            confirmDismissed = true
            return
          }
          // Free text under "Other" is neither answer: ask again later.
          if (answer !== CONFIRM_YES && answer !== CONFIRM_NO) continue
          await readTrust()
          trust = withAnswer(trust, prefix, answer === CONFIRM_YES)
          await within($.store.set(TRUST_KEY, trust), 2000)?.catch(() => undefined)
        }
        checkSoon?.()
      } finally {
        confirming = false
      }
    }
    // Before a check (Gipity 6811cc2e point 2): wait for the conversation's
    // id, and in the Claude app's spare process for its conversation. Runs
    // holding the check's flag, so a slow transcript scan (up to a second
    // a project folder) never runs alongside the next tick's. True when the
    // check may go on, still holding the flag; false once it is released.
    // `mine` is the check's own turn (0.3.21): once it was replaced as stuck
    // it stops here and leaves the flag to the check that replaced it.
    const readyToCheck = async (mine: () => boolean): Promise<boolean> => {
      try {
        // Never check before this conversation's id is known (up to ~30 s):
        // a check without it can't be told apart from the agent's others.
        if (!where.sessionId && waitedForId < 6) {
          waitedForId += 1
          if (waitedForId === 1 || waitedForId === 3) void gather()
          if (mine()) polling = false
          return false
        }
        // The Claude app's spare process (0.3.22): no check, and no code,
        // until a conversation shows itself here. Its folder and id are read
        // again each time, since the spare goes on to serve a conversation.
        if (isSpareFolder(cwdFull ?? where.folder) && !promptSeen) {
          // The scan below can take a while, and a spare window never gets
          // as far as a check: count this turn from now, so it is replaced
          // as stuck only if the scan itself never comes back.
          const now = await within($.clock.now(), 2000)
          if (!mine()) return false
          if (now !== undefined) pollingSince = now
          await gather()
          if (!mine()) return false
          if (isSpareFolder(cwdFull ?? where.folder) && !promptSeen) {
            const found = await findTranscript(mine)
            if (!mine()) return false
            if (!found) {
              say(SPARE_STATUS)
              polling = false
              return false
            }
          }
        }
        return true
      } catch (err) {
        if (mine()) polling = false
        throw err
      }
    }
    // A check that never settled (0.3.21): replaced after STUCK_CHECK_MS, so
    // it can't silence the heartbeat until the process restarts. Run before
    // the interval chooses between a check and a lease renewal, so a check
    // stuck while "holding" is found too.
    const replaceStuck = async () => {
      if (!polling) return
      const now = await within($.clock.now(), 2000)
      if (now === undefined || !polling || !checkIsStuck(pollingSince, now)) return
      $.ui.log('Live on Dashera: a check never finished; starting over')
      pollGen += 1
      polling = false
      holding = false
    }
    const tick = async () => {
      if (polling || !interval) return
      polling = true
      // This check's turn. Once it is replaced as stuck, mine() is false and
      // it applies nothing more: no state, no wake-up, no next check.
      const gen = ++pollGen
      const mine = () => gen === pollGen
      pollingSince = tickAt
      if (!(await readyToCheck(mine))) return
      // A connector that refused the details may have been updated: offer
      // them again every 5 minutes.
      if (!sendWhere && Date.now() - whereDroppedAt > 5 * 60_000) sendWhere = true
      pushed = false
      try {
        const at = await $.clock.now()
        if (!mine()) return
        pollingSince = at
        tickAt = at
        // One live copy (0.3.8): no check while another copy holds the lease.
        const leased = await leaseTurn(at)
        if (!mine()) return
        if (!leased) {
          say(broken ? BROKEN_STATUS : newerHolds ? NEWER_COPY_STATUS : OTHER_COPY_STATUS)
          stillPending = false
          due = null
          return
        }
        if (endedPause) return
        // Stood down (0.3.5): only the occasional check, in case the copy
        // Dashera wakes went away.
        if (standingDown && at < probeAt) return
        // Continuity: the id now (a resume or a /clear changes it, and no
        // session.start says so). A changed one names the id it continues.
        const idNow = await within($.session.id(), 2000)
        if (!mine()) return
        if (idNow && where.sessionId && idNow !== where.sessionId) {
          const from = connectedId ?? where.sessionId
          // The id a fork or /clear heard here starts: a new conversation.
          const fresh = startedNew !== null && (startedNew.sessionId === null || startedNew.sessionId === idNow)
          if (fresh) {
            startedNew = { sessionId: idNow }
          } else if (endedBy !== 'clear' && from !== idNow) {
            previousId = from
            previousSince = at
          }
          endedBy = null
          where.sessionId = idNow
          transcript = null
          titleReadAt = Number.NEGATIVE_INFINITY
          lastSentTitle = null
          sessionCode = null
          codePrefix = null
          codeConnected = false
        }
        // The fork's own id, whichever was noticed first (the new id or the
        // event that named it): nothing waits to be carried into it.
        if (startedNew?.sessionId && startedNew.sessionId === where.sessionId) {
          previousId = null
          previousSince = 0
          resumed = false
        }
        // Resumed in a new process: the id this conversation itself last
        // connected under, read from its own transcript. Never the folder's.
        if (resumed && !previousId && where.sessionId) {
          // A fork or /clear this session heard before a reload: its own.
          const mark = (await within($.state.get(NEW_CONVERSATION), 2000))?.value
          if (!mine()) return
          const forked = mark && (mark.sessionId === null || mark.sessionId === where.sessionId)
          let path: string | null = null
          if (!forked) {
            if (resumedTranscript) path = resumedTranscript
            else {
              const look = await lookForTranscript(mine)
              if (!mine()) return
              // Not through the folders yet (Gipity b0b68d61): no check goes
              // out before this conversation's own transcript has been
              // looked for, or it would connect under a new code and lose
              // the session it continues. The next check takes the look up
              // where it stopped; after RESUME_LOOKS_MAX it goes on without.
              if (!look.path && !look.done && resumeLooks < RESUME_LOOKS_MAX) {
                resumeLooks += 1
                return
              }
              path = look.path
            }
          }
          resumed = false
          resumeLooks = 0
          if (!forked) {
            const head = path
              ? await within(
                  $.process.run(['head', '-c', String(RESUME_HEAD_BYTES), path], { timeoutMs: 3000 }),
                  4000,
                )
              : undefined
            if (!mine()) return
            const ids = head && head.exitCode === 0 ? transcriptSessionIds(head.stdout) : []
            if (ids.some(x => x !== where.sessionId)) {
              const store = conversationsOf(await within($.store.get(CONVERSATIONS_KEY), 2000))
              if (!mine()) return
              const from = resumedFrom(store, ids, where.sessionId, Date.now())
              if (from) {
                previousId = from
                previousSince = at
              }
            }
          }
        }
        if (previousId && at - previousSince > PREVIOUS_SEND_MS) previousId = null
        if (at - titleReadAt >= TITLE_REFRESH_MS) {
          titleReadAt = at
          await readTitle()
          if (!mine()) return
        }
        // The tool list can hang while an MCP server reconnects (0.3.21):
        // this tick goes on with the last list, or skips without one. Which
        // connectors are confirmed is still read fresh below.
        const listed = await within($.tool.list(), TOOL_LIST_TIMEOUT_MS)
        if (!mine()) return
        if (listed) lastTools = listed
        const tools = listed ?? lastTools
        if (!tools) return
        // The Dashera connectors (0.3.9): a wake_status beside check_in or
        // advance_cursor under one prefix. From 0.3.17 only those the owner
        // confirmed are checked, written to or woken through.
        const offered = dasheraConnectors(tools.map(t => t.name))
        if ((await readTrust()) === 'absent') await migrateTrust(offered)
        if (!mine()) return
        connectors = checkedConnectors(offered, trust)
        const found = wakeTools(tools, lastGood).filter(t => {
          const p = mcpPrefix(t.name)
          return p !== null && connectors.has(p)
        })
        // The confirmed connectors' prefixes, so their calls read "Using
        // Dashera": rebuilt each check, so a forgotten one drops out.
        dasheraPrefixes.clear()
        for (const p of connectors) dasheraPrefixes.add(p)
        if (found.length === 0 && unconfirmed(offered, trust).length > 0) {
          // A connector offers Dashera's tools and nobody has said whether
          // it is Dashera: ask (once per computer), and check nothing yet.
          say(CONFIRM_STATUS)
          void confirmConnectors?.(unconfirmed(offered, trust))
          return
        }
        if (found.length === 0 && offered.size > 0) {
          // Every connector offering Dashera's tools was refused.
          say(NONE_CONFIRMED_STATUS)
          return
        }
        if (found.length === 0) {
          // Connected to a Dashera that predates it, or not at all.
          say(
            tools.some(t => /dashera/i.test(t.name + t.description) && /__whoami$/.test(t.name))
              ? 'Live on Dashera: waiting for Dashera to offer it'
              : 'Live on Dashera: add the Dashera connector to turn it on',
          )
          return
        }
        // In auto mode a check no message of the user's asked for is refused,
        // by $.tool.call and $.mcp.call alike, unless a permission allow rule
        // covers the tool (found by the HG agent, 2 Nov). With two Dashera
        // connectors only one may be allowed, so try each, the last one that
        // answered first.
        // `wanted` says whether anyone still waits for this answer: false once
        // its own time ran out (askWithin) or the check was replaced. A call
        // that fails after that must not start the fallback: it would send
        // this check's old arguments (review 4f28a561, point 1).
        const ask = async (
          name: string,
          extra: Record<string, string | boolean>,
          wanted: () => boolean,
        ): Promise<Reply> => {
          const server = name.replace(/^mcp__/, '').replace(/__wake_status$/, '')
          try {
            const r = await $.mcp.call(server, 'wake_status', extra)
            const text = r.content
              .map(b => ((b as { type?: string }).type === 'text' ? (b as { text: string }).text : ''))
              .join('\n')
            return { text: text || JSON.stringify(r.structuredContent ?? null), failed: r.isError }
          } catch (err) {
            if (!wanted()) return { text: String(err), failed: true }
            selfCalls += 1
            try {
              const r = await $.tool.call({
                tool: name as `mcp__${string}__${string}`,
                ...extra,
              } as { tool: `mcp__${string}__${string}` })
              const text = r.text ?? JSON.stringify(r.result ?? null)
              return { text, failed: r.deny !== undefined || !!r.isError }
            } catch {
              return { text: String(err), failed: true }
            } finally {
              selfCalls -= 1
            }
          }
        }
        // A check that never answers must not stop the next ones: in a cloud
        // session a hung call held every later check for 6 minutes and the
        // session showed as not live (HG, 2 Nov 2026). Give up after 12 s,
        // inside one tick; the next tick asks again.
        const TIMED_OUT: Reply = { text: 'timed out', failed: true }
        const askWithin = async (name: string, extra: Record<string, string | boolean | number>) => {
          let waiting = true
          const reply = await within(
            ask(name, extra as Record<string, string | boolean>, () => waiting && mine()),
            'waitSeconds' in extra ? WAIT_TIMEOUT_MS : 12_000,
          )
          waiting = false
          return reply ?? TIMED_OUT
        }
        let answer: Answer | null = null
        let refused: Reply | undefined
        // The conversation's title goes with the details, when it changed.
        const sending = titleToSend(title, lastSentTitle)
        const extra = sendWhere ? { ...where, ...(sending ? { title: sending } : {}) } : {}
        // Still waiting on its person (0.3.22): the label is true now, so it
        // stays fresh in Dashera (a minute) however long the prompt waits.
        if (activity?.label === WAITING_LABEL && running.size > 0) activity = { label: WAITING_LABEL, at }
        // The turn report (0.3.6) rides on this same check; never from a
        // copy that stands down.
        const inFlightNow = toolsAt(at)
        const turnValue = standingDown
          ? null
          : turnStartedAtToSend(turnLive(at), runningSince, at, turnSent, inFlightNow.live, waitingSince())
        const deliveredValue = standingDown ? null : deliveredPending
        const resultValue = standingDown ? null : deliveryPending
        // Activity (0.3.7): only beside a running turn's start, never "none".
        const activityValue =
          turnValue && turnValue !== 'none' && activity && activity.at >= runningSince ? activity : null
        // Tool in flight (0.3.18): when the oldest call still running in this
        // turn started, only beside a running turn's start. A time, nothing else.
        const inFlight = turnValue && turnValue !== 'none' ? inFlightNow.live : null
        // A call past the 2 hours that hasn't answered (review 84262015): said
        // on every check until it answers, beside a turn's start or without.
        const expiredTool = standingDown ? null : inFlightNow.expired
        let reported: { turn: string | null; delivered: string | null; result: DeliveryResult | null } | null = null
        for (const t of found) {
          // Continuity: only to a Dashera whose tool takes it (an older tool
          // list refuses an unknown field), and never instead of the rest.
          const prev = sendWhere && previousId && takesPrevious(t) ? previousId : null
          // Which copy asks, only to a Dashera that takes it (0.3.1).
          const withInstance = sendWhere && takesInstance(t) ? { ...extra, instance } : extra
          const turn = sendWhere && turnValue && takesTurnStarted(t) ? turnValue : null
          const delivered = sendWhere && deliveredValue && takesDelivered(t) ? deliveredValue : null
          const act =
            turn && activityValue && takesActivity(t) && (activityValue.label !== WAITING_LABEL || waitingTaken.has(t.name))
              ? activityValue
              : null
          const tool = turn && inFlight !== null && takesToolInFlight(t) ? inFlight : null
          const expired = sendWhere && expiredTool !== null && takesToolExpired(t) ? expiredTool : null
          const result = sendWhere && resultValue && takesDeliveryResult(t) ? resultValue : null
          const isBroken = sendWhere && broken && takesDeliveryBroken(t)
          // Push (0.3.11; every check from 0.3.12, turns too): once Dashera
          // can hold a check, no check runs on a timer. A turn's report rides
          // on each new held check; knownMarker lets Dashera hold while the
          // item this copy already has is still pending.
          const wait = sendWhere && !standingDown && takesWait(t, waitRefused)
          const base: Record<string, string | boolean | number> = {
            ...withInstance,
            ...(turn ? { turnStartedAt: turn } : {}),
            ...(act ? { activity: act.label, activityAt: new Date(act.at).toISOString() } : {}),
            ...(tool !== null ? { toolInFlightSince: new Date(tool).toISOString() } : {}),
            ...(expired !== null ? { toolExpiredSince: new Date(expired).toISOString() } : {}),
            ...(sendWhere && !standingDown && permissionMode && takesPermissionMode(t) ? { permissionMode } : {}),
            ...(delivered ? { deliveredMarker: delivered } : {}),
            ...(result ? { deliveryResult: result } : {}),
            ...(isBroken ? { deliveryBroken: true } : {}),
            ...(wait ? { waitSeconds: WAIT_SECONDS } : {}),
            ...(wait && knownMarker ? { knownMarker } : {}),
          }
          holding = wait
          let reply = await askWithin(t.name, prev ? { ...base, previousSessionId: prev } : base).finally(() => {
            if (mine()) holding = false
          })
          // Replaced while it waited (review 6811cc2e, finding 1): an answer
          // that lands now is the old check's, and the new one's marker,
          // wake-up and flags are not its to change. The same after each
          // retry below.
          if (!mine()) return
          if (reply === TIMED_OUT) return
          // A connection that refuses waitSeconds (0.3.14): never send it
          // there again, and ask this time without it.
          if (wait && refusedWait(reply)) {
            waitRefused = true
            const { waitSeconds: _w, knownMarker: _k, ...plain } = base
            void _w
            void _k
            reply = await askWithin(t.name, prev ? { ...plain, previousSessionId: prev } : plain)
            if (!mine()) return
            if (reply === TIMED_OUT) return
          }
          if (prev && (reply.failed || !parse(reply.text))) {
            reply = await askWithin(t.name, base)
            if (!mine()) return
            if (reply === TIMED_OUT) return
          }
          let withDetails = sendWhere
          // A session whose connector loaded its tool list before Dashera took
          // session details refuses the extra fields: ask plainly from now on.
          if (sendWhere && (reply.failed || !parse(reply.text))) {
            const first = reply
            reply = await askWithin(t.name, {})
            if (!mine()) return
            withDetails = false
            if (reply === TIMED_OUT) return
            if (!reply.failed && parse(reply.text) && dropWhereAfter(first, reply)) {
              sendWhere = false
              whereDroppedAt = Date.now()
            }
          }
          answer = reply.failed ? null : parse(reply.text)
          if (answer) {
            // Only an answer to a check that named this session says what is
            // taken; a plain check's answer has no list and changes nothing.
            if (withDetails) {
              if (acceptsWaiting(answer)) waitingTaken.add(t.name)
              else waitingTaken.delete(t.name)
            }
            pushed = wait && answer.push === true
            knownMarker = answer.pending === true && typeof answer.marker === 'string' ? answer.marker : null
            lastGood = t.name
            if (withDetails && sending) lastSentTitle = sending
            if (withDetails) reported = { turn, delivered, result }
            break
          }
          refused ??= reply
        }
        // Dashera got the turn report: the same is not sent again.
        if (answer && reported) {
          if (reported.turn) turnSent = reported.turn
          if (reported.delivered && deliveredPending === reported.delivered) deliveredPending = null
          if (reported.result && deliveryPending === reported.result) deliveryPending = null
        }
        if (!answer) {
          // Say why, and what to allow, instead of going quiet.
          const reason = blockedReason(refused?.text)
          say(`Live on Dashera: paused (${reason}; allow ${found[0]!.name})`)
          // Once per session, when a permission setting is what blocks it,
          // have the agent ask its person for the one-tool rule, so they
          // only say yes (2 Nov 2026: "one-click Live on Dashera").
          if (!askedForRule && reason !== 'the connector refused the check') {
            askedForRule = true
            // A refused or failed submit just means no reminder this time.
            void within(
              $.prompt.submit({ text: ruleRequest(found[0]!.name, reason) }).then(
                r => ('drop' in r && r.drop !== undefined ? 'dropped' : 'entered') as DeliveryResult,
                () => 'dropped' as const,
              ),
              SUBMIT_ANSWER_MS,
            ).then(r => recordDelivery(r ?? 'queued', 'prompt'))
          }
          return
        }
        // Ended on purpose (0.2.15): say so and stop checking until the next
        // prompt in this conversation.
        if (answer.ended) {
          endedPause = true
          sessionCode = null
          codeConnected = false
          say(ENDED_STATUS)
          return
        }
        // Another copy is the one Dashera wakes (0.3.5): stop checking, say
        // so once, and ask again only every STAND_DOWN_RECHECK_MS. Nothing
        // this copy held is delivered.
        if (answer.standDown === true) {
          if (!standingDown) {
            standingDown = true
            say(STAND_DOWN_STATUS)
          }
          // The copy Dashera wakes reports this conversation's turns now.
          turnSent = null
          deliveredPending = null
          queuedMarker = null
          deliveryPending = null
          activity = null
          probeAt = at + STAND_DOWN_RECHECK_MS
          stillPending = false
          due = null
          return
        }
        // Alone again: back to checking as usual.
        standingDown = false
        // Older Dashera (one live session) may still say standingBy.
        sessionCode = safeSessionCode(answer.session?.code)
        // Writes get the code only through the connector that gave it, and
        // only while this conversation is connected and live (0.3.9).
        codePrefix = lastGood ? mcpPrefix(lastGood) : null
        codeConnected = !!sessionCode && answer.connected !== false && !answer.standingBy
        // Continuity: connected under this id now. Remember it (here and in
        // the plugin's store, per conversation id) so a later id can name it.
        if (answer.connected !== false && sessionCode && where.sessionId) {
          previousId = null
          if (connectedId !== where.sessionId || at - rememberedAt > 10 * 60_000) {
            connectedId = where.sessionId
            rememberedAt = at
            const id = where.sessionId
            void (async () => {
              const store = conversationsOf(await within($.store.get(CONVERSATIONS_KEY), 2000))
              await within($.store.set(CONVERSATIONS_KEY, rememberConversation(store, id, Date.now())), 2000)
              // 0.3.0's per-folder ids are never read again: cleared.
              const legacy = await within($.store.get(LEGACY_CONTINUITY_KEY), 2000)
              if (legacy && typeof legacy === 'object' && Object.keys(legacy).length > 0) {
                await within($.store.set(LEGACY_CONTINUITY_KEY, {}), 2000)
              }
            })()
          }
        }
        // Renamed on its card in Dashera: this conversation takes the name
        // at its next prompt.
        const fromDashera = titleFromDashera(answer, title)
        if (fromDashera) pendingTitle = fromDashera
        const label = sessionCode ? ` · ${sessionCode}` : ''
        say(
          answer.connected === false
            ? 'Dashera: not connected (paste the connect message to make this a live session)'
            : answer.standingBy
            ? 'Live on Dashera: standing by (a newer session is live)'
            : answer.pending
              ? `Dashera: new work waiting${label}`
              : `Live on Dashera${label}`,
        )
        // Only addressed items make an answer pending: Dashera leaves out
        // what addresses another session, and quiet posts (listed at
        // check_in, they wake nobody).
        stillPending = answer.pending === true && !answer.standingBy && answer.connected !== false
        // Handled meanwhile (the agent's own turn checked in): nothing is due.
        if (!stillPending) due = null
        if (stillPending && answer.marker && answer.marker !== lastMarker) {
          burstMarker = answer.marker
          for (const o of safeOrgIds(answer.organizationIds)) if (!burstOrgs.includes(o)) burstOrgs.push(o)
          if (!burst) {
            // The flag is taken only once the time is read and this check is
            // still the current one: a check replaced while its clock read
            // hung used to leave the flag set with no wait scheduled, and
            // the replacement's item was never delivered (review 4f28a561,
            // point 2). A read that doesn't answer falls back to the
            // check's own start.
            const now = (await within($.clock.now(), CLOCK_READ_MS)) ?? at
            if (!mine()) return
            if (!burst) {
              burst = true
              // Wait out the burst, never closer than MIN_GAP_MS to the last
              // wake, and never longer than WAKE_MAX_WAIT_MS from this, its
              // first item: later items join it and never restart the wait.
              const wait = Math.min(
                WAKE_MAX_WAIT_MS,
                Math.max(WAKE_DEBOUNCE_MS, lastWakeAt + MIN_GAP_MS - now),
              )
              after(wait, () => void wakeForBurst())
            }
          }
        }
        // A wake-up held by a turn, or dropped, goes now if it can.
        if (due) await deliver()
        if (!mine()) return
        // Not connected, and the agent tried to connect it (0.3.5): the
        // note, once per conversation, when the session is idle.
        const conv = where.sessionId
        if (answer.connected === false && engaged && conv && !notedFor.has(conv) && !turnLive(at)) {
          const note = notConnectedNote(sessionCode, typeof answer.refused === 'string')
          const tries = noteTries.get(conv) ?? 0
          if (note && tries < NOT_CONNECTED_TRIES) {
            noteTries.set(conv, tries + 1)
            const sent = await within(
              $.prompt.submit({ text: note }).then(
                r => !('drop' in r && r.drop !== undefined),
                () => false,
              ),
              SUBMIT_ANSWER_MS,
            )
            if (!mine()) return
            await recordDelivery(sent === undefined ? 'queued' : sent ? 'entered' : 'dropped', 'prompt')
            // No answer in time: it waits in the engine's queue.
            if (sent !== false) {
              notedFor.add(conv)
              engaged = false
            }
          }
        }
      } catch {
        // The connector may be reconnecting; the next tick tries again.
      } finally {
        // A check replaced as stuck leaves the flag, and the next held
        // check, to the one that replaced it.
        if (mine()) polling = false
        // Push (0.3.11): Dashera held that check, so hold the next one now.
        if (mine() && pushed && interval && !endedPause) {
          const gap = PUSH_MIN_GAP_MS - ((await $.clock.now()) - tickAt)
          nextHeld?.cancel()
          nextHeld = after(Math.max(1_000, gap), () => {
            nextHeld = null
            void tick()
          })
        }
      }
    }
    // While a held check is open the lease is still renewed every POLL_MS,
    // with no call to Dashera, so no other copy takes it over meanwhile.
    let renewing = false
    const renewWhileHolding = async () => {
      if (renewing) return
      renewing = true
      try {
        await leaseTurn(await $.clock.now())
      } finally {
        renewing = false
      }
    }
    // The checks: every POLL_MS, the first after 5 s. A turn ended: check a
    // second later, so a held wake-up goes at once (while a check is held,
    // the wake-up that waited for the turn goes then, without a check).
    interval = $.clock.every(
      POLL_MS,
      () => void replaceStuck().then(() => (holding || nextHeld ? renewWhileHolding() : tick())),
    )
    after(5_000, () => void tick())
    checkSoon = () => {
      if (interval) after(1_000, () => void (holding ? deliver() : tick()))
    }
    return started
  })
}
