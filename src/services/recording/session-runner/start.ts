/** What the start reads before it joins: this channel's settings and who is in the room. */
import type { Client } from 'discord.js'
import type { ChannelSettings } from '@/services/settings/settings-store.js'
import { readVoiceChannel } from '@/clients/discord/voice-channel.js'
import type { SessionRunnerParams } from '@/services/recording/session-runner/params.js'

/** The container's OWN settings for this channel: the scene's over the world defaults, field by field. */
export async function readChannelSettings(p: SessionRunnerParams): Promise<ChannelSettings> {
  // This is the ONLY source of
  // Deepgram keywords/keyterms — the session policy
  // carries the consent set and nothing operational. Without boosts the
  // model misses player names ("Keyway" instead of "Keawe"), monster names,
  // jargon, etc.; hosted installations get the file written by core (the
  // `/data/disrecord` bind), self-hosters edit it via dashboard/control API.
  let channelSettings: ChannelSettings = {}
  try {
    channelSettings = await p.settingsStore.effective(p.guildId, p.voiceChannelId)
  } catch (err) {
    // Never fail a recording over configuration — fall back to whatever the
    // platform (or env) supplies, which is exactly the pre-settings behaviour.
    p.logger.warn({ err }, 'settings lookup failed — falling back to session policy / env defaults')
  }
  // Once per start, before the voice join, so a start that fails there still
  // says what it read. Counts only: keywords and keyterms hold player names.
  const { keywords, keyterms, threadNameTemplate } = channelSettings
  p.logger.info(
    { guildId: p.guildId, keywords: keywords?.length ?? 0, keyterms: keyterms?.length ?? 0, threadNameTemplate: Boolean(threadNameTemplate) },
    'channel settings resolved',
  )
  return channelSettings
}

/** Who is in the voice channel, the bot aside. */
export async function voiceMemberIds(client: Client, voiceChannelId: string): Promise<string[]> {
  const channel = await readVoiceChannel(client, voiceChannelId)
  return channel ? Array.from(channel.members.keys()).filter((id) => id !== client.user?.id) : []
}
