/**
 * The settings document, pure: normalizing it off untrusted input, and resolving what applies to a channel.
 *
 * ## ⚠️ The invariant that makes this safe to hand to a user
 *
 * THIS DOCUMENT CONTAINS NO CREDENTIALS AND NO PLATFORM IDENTIFIERS.
 *
 * It is downloadable and uploadable, so it must stay comfortable in the open:
 *   - Credentials live in process env and are unreachable from any route. The
 *     hosted bot token is SHARED across every CFG user's container, so one leak
 *     is a platform-wide compromise; the platform Deepgram key never enters the
 *     container at all (short-lived grant tokens instead). A user's own
 *     Deepgram key stays encrypted in core's DB — a config file people email
 *     to each other is the wrong home for a billing credential.
 *   - Identifiers are Discord snowflakes only, never a platform `User.id`.
 *     That is what lets a self-hoster with no CFG account use the same file,
 *     and what keeps an export from carrying platform data off-platform.
 *
 *     ONE deliberate exception: {@link AccessGrant.id} is an opaque key chosen
 *     by whoever issued the grant, so on a platform-integrated instance it will
 *     be a campaign or party id. It is not a credential and means nothing
 *     without platform access, but it is foreign — so it appears only when
 *     someone has opted into integration, never in the default minimal setup,
 *     and grant MEMBERS are still Discord ids so the grant works without it.
 *
 * {@link pickChannelSettings} is the enforcement point: an explicit allow-list,
 * never an object spread. Keep it that way — a spread would let a caller plant
 * a `discordToken` key and have it echoed straight back out of the export.
 *
 */
import { isSnowflake } from '@/utils/snowflake.js'
import type { AccessGrant, ChannelSettings, DisrecordSettingsFile, GuildWorld } from '@/types/settings.js'

/** A fresh, empty document. */
export function emptySettingsFile(): DisrecordSettingsFile {
  return { version: 1, worlds: Object.create(null) as Record<string, GuildWorld> }
}

/**
 * Keys `pickChannelSettings` copies. Declared as data so a test can assert the
 * allow-list matches the interface rather than trusting they were kept in step.
 */
export const CHANNEL_SETTINGS_KEYS = [
  'keywords',
  'keyterms',
  'transcriptionEnabled',
  'deepgramModel',
  'deepgramLanguage',
  'outputChannelId',
  'outputThreadId',
  'threadNameTemplate',
] as const

/**
 * Copy ONLY known settings fields off untrusted input.
 *
 * ⚠️ THE ALLOW-LIST IS A SECURITY BOUNDARY, NOT TIDINESS. Never replace this
 * with a spread or `Object.assign`. Input reaches here from an HTTP body and
 * from an uploaded file, and the result is served back out of the export, so
 * either would let anyone plant `{"discordToken":"…"}` and read it straight
 * back.
 *
 * The two differ in a second way worth knowing before reaching for one:
 * `{...src}` defines own properties, so a `__proto__` key lands as inert data —
 * but `Object.assign` ASSIGNS, which trips the `__proto__` setter and pollutes
 * the prototype chain. Copying named keys onto a null-prototype object avoids
 * both by construction and needs no such reasoning.
 */
export function pickChannelSettings(input: unknown): ChannelSettings {
  const out = Object.create(null) as Record<string, unknown>
  if (!input || typeof input !== 'object') return out as ChannelSettings
  const src = input as Record<string, unknown>

  for (const key of CHANNEL_SETTINGS_KEYS) {
    // Own properties only — an inherited value is not this object's data.
    if (!Object.prototype.hasOwnProperty.call(src, key)) continue
    const value = src[key]
    if (value === undefined || value === null) continue

    switch (key) {
      case 'keywords':
      case 'keyterms':
        // An EMPTY array is kept, and means "explicitly none". Dropping it
        // would make it impossible for a scene to turn off keywords its world
        // sets — the scene's `[]` would read as absent, and absent means
        // inherit. Blank entries inside the array are still discarded.
        if (Array.isArray(value)) {
          out[key] = value
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .map((s) => s.trim())
        }
        break
      case 'transcriptionEnabled':
        if (typeof value === 'boolean') out[key] = value
        break
      default:
        // Same reasoning for strings: `''` clears an inherited thread target or
        // template. Only a non-string is rejected outright.
        if (typeof value === 'string') out[key] = value
        break
    }
  }
  return out as ChannelSettings
}

/**
 * Resolve what actually applies to one voice channel: the scene's override
 * layered over the world's defaults, FIELD BY FIELD.
 *
 * Field-by-field matters — object-level "scene wins if present" would mean
 * setting one keyword on a channel silently discarded the world's thread
 * target. Pure and I/O-free so the precedence rule is unit-testable on its own.
 */
export function effectiveSettings(
  world: GuildWorld | undefined,
  voiceChannelId: string,
): ChannelSettings {
  if (!world) return Object.create(null) as ChannelSettings
  const defaults = pickChannelSettings(world.defaults)
  const scene = pickChannelSettings(world.scenes?.[voiceChannelId])
  const out = Object.create(null) as Record<string, unknown>
  for (const key of CHANNEL_SETTINGS_KEYS) {
    const sceneValue = (scene as Record<string, unknown>)[key]
    const defaultValue = (defaults as Record<string, unknown>)[key]
    const resolved = sceneValue !== undefined ? sceneValue : defaultValue
    if (resolved !== undefined) out[key] = resolved
  }
  return out as ChannelSettings
}

/** Normalize one world off untrusted input, dropping anything unrecognised. */
function pickWorld(input: unknown): GuildWorld | null {
  if (!input || typeof input !== 'object') return null
  const src = input as Record<string, unknown>
  const world: GuildWorld = {
    defaults: pickChannelSettings(src.defaults),
    scenes: Object.create(null) as Record<string, ChannelSettings>,
  }
  if (typeof src.name === 'string' && src.name.length > 0) world.name = src.name

  if (src.scenes && typeof src.scenes === 'object') {
    for (const [channelId, value] of Object.entries(src.scenes as Record<string, unknown>)) {
      if (!isSnowflake(channelId)) continue
      world.scenes[channelId] = pickChannelSettings(value)
    }
  }

  const grants = pickGrants(src.grants)
  if (grants.length > 0) world.grants = grants
  return world
}

export function pickGrants(input: unknown): AccessGrant[] {
  if (!Array.isArray(input)) return []
  const out: AccessGrant[] = []
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const src = raw as Record<string, unknown>
    if (src.scope !== 'party' && src.scope !== 'campaign') continue
    if (typeof src.id !== 'string' || src.id.length === 0) continue

    const grant: AccessGrant = { scope: src.scope, id: src.id }
    if (typeof src.label === 'string' && src.label.length > 0) grant.label = src.label
    if (Array.isArray(src.scenes)) {
      const scenes = src.scenes.filter((s): s is string => typeof s === 'string' && isSnowflake(s))
      if (scenes.length > 0) grant.scenes = scenes
    }
    if (Array.isArray(src.members)) {
      const members: AccessGrant['members'] = []
      for (const m of src.members) {
        if (!m || typeof m !== 'object') continue
        const member = m as Record<string, unknown>
        const seat = member.seat
        if (typeof member.discordUserId !== 'string' || !isSnowflake(member.discordUserId)) continue
        if (seat !== 'gm' && seat !== 'assistant_gm' && seat !== 'player') continue
        members.push({ discordUserId: member.discordUserId, seat })
      }
      if (members.length > 0) grant.members = members
    }
    out.push(grant)
  }
  return out
}

/** True when a world carries no configuration at all and is not worth storing. */
export function isEmptyWorld(world: GuildWorld): boolean {
  return (
    !world.name &&
    Object.keys(world.defaults ?? {}).length === 0 &&
    Object.keys(world.scenes ?? {}).length === 0 &&
    (world.grants?.length ?? 0) === 0
  )
}

/**
 * Refuse to STORE an id the reader would throw away. Loud beats silent: the
 * alternative is a write that appears to succeed and is gone by the next read.
 */
export function assertSnowflake(value: string, field: string): void {
  if (isSnowflake(value)) return
  throw new Error(`settings: ${field} must be a Discord snowflake, got ${JSON.stringify(value)}`)
}

/**
 * Normalize a whole document off untrusted input — the import path, and the
 * parse path for a file someone hand-edited. Unknown keys are dropped, never
 * carried through.
 */
export function parseSettingsFile(input: unknown): DisrecordSettingsFile {
  const file = emptySettingsFile()
  if (!input || typeof input !== 'object') return file
  const src = input as Record<string, unknown>
  if (!src.worlds || typeof src.worlds !== 'object') return file

  for (const [guildId, value] of Object.entries(src.worlds as Record<string, unknown>)) {
    if (!isSnowflake(guildId)) continue
    const world = pickWorld(value)
    if (world) file.worlds[guildId] = world
  }
  return file
}
