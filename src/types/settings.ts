/** The settings document's shapes: a guild is a world, a voice channel a scene. */

/**
 * Operational config for one voice channel — what the container needs to run a
 * recording. Every field optional: absent means "inherit, or use the global
 * env default".
 *
 * ⚠️ Adding a field here means adding it to {@link pickChannelSettings} too, or
 * it will be silently dropped on write. That is the intended failure direction:
 * a forgotten field is a missing feature, whereas an open spread is a leak.
 */
export interface ChannelSettings {
  /** Deepgram keyword boosts, as an array (not a CSV string). */
  keywords?: string[]
  /** Deepgram nova-3 keyterms. Separate from `keywords`, as SessionPolicy already treats them. */
  keyterms?: string[]
  /** Whether live transcription runs. Absent ⇒ the container's global default. */
  transcriptionEnabled?: boolean
  /** Deepgram model override, e.g. `nova-3`. */
  deepgramModel?: string
  /** Deepgram language override, e.g. `en`. */
  deepgramLanguage?: string
  /** Text channel the recording thread is created under. Discord snowflake. */
  outputChannelId?: string
  /** Existing thread to reuse instead of creating one. Discord snowflake. */
  outputThreadId?: string
  /** Thread-name template, e.g. `{{voiceChannel}} - {{date}} - {{kind}}`. */
  threadNameTemplate?: string
}

/** Seat a granted member holds. Mirrors the platform's campaign participant roles. */
export type GrantSeat = 'gm' | 'assistant_gm' | 'player'

/**
 * OPTIONAL platform integration: a party- or campaign-scoped access grant.
 *
 * Absent in the default minimal setup — a self-hoster never needs one. When a
 * CFG party or campaign is bound, core projects its membership down into this
 * shape so ReSesh can read party/campaign access from DisRecord directly
 * instead of from the platform.
 *
 * ⚠️ Members are keyed by DISCORD id, not platform `User.id`. A self-hoster has
 * Discord ids and no CFG accounts, and the file must not carry platform data.
 */
export interface AccessGrant {
  scope: 'party' | 'campaign'
  /** Opaque to DisRecord — meaningful only to whoever issued the grant. */
  id: string
  /** Human label, so a downloaded file reads. */
  label?: string
  /** Voice channels covered. Absent or empty ⇒ the whole world. */
  scenes?: string[]
  members?: Array<{ discordUserId: string; seat: GrantSeat }>
}

/** One Discord guild — a "world", in the Foundry shape. */
export interface GuildWorld {
  /** Cosmetic cache so a downloaded file is readable. The gateway is authoritative. */
  name?: string
  /** World-level defaults every scene inherits unless it overrides them. */
  defaults: ChannelSettings
  /** Per-voice-channel overrides — "scenes". */
  scenes: Record<string, ChannelSettings>
  /** Optional platform integration; see {@link AccessGrant}. */
  grants?: AccessGrant[]
}

/** On-disk root. One document per DisRecord instance. */
export interface DisrecordSettingsFile {
  version: 1
  worlds: Record<string, GuildWorld>
}
