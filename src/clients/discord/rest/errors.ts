import { RESTJSONErrorCodes } from 'discord.js'

/** Discord answered a call with a failure, or the relay could not carry it. */
export class DiscordRestError extends Error {
  constructor(
    message: string,
    /** Discord's JSON error code, when it sent one. */
    public readonly code: number | null,
    /** Discord's HTTP status, or the relay's own when it refused the call. */
    public readonly status: number | null,
    /** Seconds to wait before the next call, when the relay is rate-limiting. */
    public readonly retryAfterSec: number | null = null,
    /** Why the relay refused to carry the call; null when Discord itself answered. */
    public readonly relayReason: string | null = null,
  ) {
    super(message)
    this.name = 'DiscordRestError'
  }
}

/** Discord's answers for a channel that is gone or that the bot cannot see. */
export const UNREADABLE_CODES: ReadonlySet<unknown> = new Set([
  RESTJSONErrorCodes.UnknownChannel,
  RESTJSONErrorCodes.MissingAccess,
])
