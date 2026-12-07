import { ActivityType, type Client } from 'discord.js'
import type { Logger } from '@/clients/logger/logger.js'

export interface RecordingPresenceParams {
  recordingId: string
  client: Client
  logger: Logger
}

/**
 * The bot's recording indicator: members see "🔴 Recording session" under ReSesh in the member list while a session
 * records. Presence updates are a bot self-update — no Discord permissions are required (no CHANGE_NICKNAME,
 * MANAGE_GUILD, etc.) — and every failure is logged and the session continues either way.
 *
 * Multi-tenant caveat: presence is keyed on the bot identity, not the guild. If two disrecord containers run
 * concurrently for the same ReSesh bot token (separate users / separate guilds), the most recent presence update wins
 * globally. For solo / single-tenant deployments this is fine; at scale we'd need a central coordinator to manage a
 * shared "any session active?" presence. Acceptable for now.
 */
export class RecordingPresence {
  /** Whether this session set the indicator, so the stop clears it only once. */
  private presenceSet = false

  constructor(private readonly params: RecordingPresenceParams) {}

  set(): void {
    try {
      const user = this.params.client.user
      if (!user) return
      user.setPresence({
        activities: [{ name: '🔴 Recording session', type: ActivityType.Watching }],
        status: 'online',
      })
      this.presenceSet = true
    } catch (err) {
      this.params.logger.warn(
        { err, recordingId: this.params.recordingId },
        'failed to set recording presence (best-effort)',
      )
    }
  }

  /** Clear the indicator {@link set} put up. No-op when it never was (e.g. start() failed before reaching it). */
  clear(): void {
    if (!this.presenceSet) return
    this.presenceSet = false
    try {
      const user = this.params.client.user
      if (!user) return
      user.setPresence({ activities: [], status: 'online' })
    } catch (err) {
      this.params.logger.warn(
        { err, recordingId: this.params.recordingId },
        'failed to clear recording presence (best-effort)',
      )
    }
  }
}
