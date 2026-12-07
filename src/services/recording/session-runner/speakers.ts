import type { DiscordRest } from '@/clients/discord/rest/rest.js'

/**
 * A speaker's name as Discord clients show it: their guild member's display name (per-guild nickname → global display
 * name → username), else their user's display name, else their id. Without the guild read, captions would show raw
 * usernames even when the speaker has a server nickname.
 */
export async function speakerName(rest: DiscordRest, guildId: string, userId: string): Promise<string> {
  try {
    const name = await rest.memberDisplayName(guildId, userId)
    if (name) return name
  } catch {
    // guild/member fetch can fail when the bot lost guild access or
    // the user left the guild. Fall through to the global User lookup.
  }
  try {
    return (await rest.readUser(userId)).displayName || userId
  } catch {
    return userId
  }
}

/** A speaker's avatar for their caption webhook, or null when it cannot be read. */
export async function speakerAvatar(rest: DiscordRest, userId: string): Promise<string | null> {
  try {
    return (await rest.readUser(userId)).avatarUrl
  } catch {
    return null
  }
}
