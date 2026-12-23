/**
 * The lease (0.3.8): which copy of the plugin checks for this session.
 * Session-scoped ($.state), so it never spans conversations.
 */
export type LiveCopyLease = { instance: string; startedAt: number; renewedAt: number; version?: string }

/**
 * A fork or a /clear heard at SessionStart (Gipity 6811cc2e point 4): the
 * conversation it started, kept in $.state so a reload of the plugin, which
 * hears no SessionStart, still carries nothing over into it.
 */
export type NewConversation = { sessionId: string | null; at: number }

declare module 'claude-code' {
  interface PluginState {
    dashera: { liveCopy: LiveCopyLease; newConversation: NewConversation }
  }
}
