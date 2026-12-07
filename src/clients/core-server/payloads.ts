/** What crosses the phone-home wire: the bodies the worker sends, the answers it reads, and the relay's refusal. */

/**
 * The per-session policy core serves at recording start: the consent set and
 * speaker names, ONLY. The worker reads Deepgram boosts from its own settings
 * store (`src/services/settings/settings-store.ts`), not from the platform. Re-adding
 * operational settings here would rebuild a round-trip that is cut on purpose.
 */
export interface SessionPolicy {
  consentedUserIds: string[]
  speakerNames: Record<string, string>
}

export interface TranscriptPayload {
  speakerId: string
  speakerName: string
  transcript: string
  isRedacted: boolean
  startSec: number
  endSec: number
  words?: Array<{ word: string; start: number; end: number; confidence: number }>
}

export interface BillingTickPayload {
  /**
   * `server_uptime` — recording skill-server container uptime, billed by
   * instance size (the unified server-uptime axis).
   * `transcription` — the optional live-transcription surcharge (platform
   * Deepgram key only).
   */
  resourceType: 'server_uptime' | 'transcription'
  /**
   * Active (non-paused) minutes measured by the worker. The worker sends NO
   * rate — core prices the tick from the session's persisted size (billing
   * is handled only in core projects).
   */
  minutes: number
  label: string
}

/** A minted Deepgram grant token + its TTL. */
export interface DeepgramTokenResult {
  accessToken: string
  expiresIn: number
}

/**
 * Why a recording stopped, as reported home. The platform keys its own
 * bookkeeping off this (which reasons mean "the table is over"), so the set
 * is shared with cfg-core-server's `/api/v1/recording/ended` route.
 */
export type RecordingEndReason =
  | 'control-stop'
  | 'user-button'
  | 'channel-empty'
  | 'scheduled-end'
  | 'event-ended'
  | 'bot-disconnected'
  | 'insufficient-coins'
  | 'shutdown'

/** Discord's own answer to a relayed call: its HTTP status and JSON body. */
export interface DiscordRelayResult {
  status: number
  body: unknown
}

/**
 * The relay itself refused or failed (not Discord). `reason` is the relay's
 * `error` code (`op_not_allowed`, `invalid_body`, `outside_recording`,
 * `installation_mismatch`, `recording_not_found`, `rate_limited`,
 * `discord_unavailable`, `no_bot`), or `unreachable` when core-server could not
 * be reached.
 */
export class DiscordRelayError extends Error {
  constructor(
    public readonly reason: string,
    public readonly status: number | null,
    /** Seconds from the relay's `Retry-After` on a 429. */
    public readonly retryAfterSec: number | null = null,
  ) {
    super(`Discord relay refused: ${reason}${status ? ` (${status})` : ''}`)
    this.name = 'DiscordRelayError'
  }
}
