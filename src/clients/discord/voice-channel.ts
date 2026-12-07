/**
 * Which channels are voice channels.
 *
 * discord.js's `channel.isVoiceBased()` answers `'bitrate' in channel`: it
 * knows a voice channel by a field Discord happens to send with one. A server
 * that speaks the Discord API without sending that field (a Spacebar instance)
 * gets every voice channel read as "not a voice channel", and a start fails
 * before it tries to join. The channel's `type` is what says it is a voice
 * channel. On Discord both checks pick the same channels.
 */

import { ChannelType, type Client, type VoiceBasedChannel } from 'discord.js'

/** True for a voice or a stage channel, known by its type. */
export function isVoiceChannelType(channel: { type: ChannelType } | null | undefined): channel is VoiceBasedChannel {
  return channel?.type === ChannelType.GuildVoice || channel?.type === ChannelType.GuildStageVoice
}

/**
 * The voice channel as discord.js holds it, for its name and who is in it. Both
 * come from the gateway, which lists every channel of the guild and tracks who
 * joins and leaves, so this normally asks Discord nothing. Null when it is gone
 * or is not a voice channel.
 */
export async function readVoiceChannel(client: Client, channelId: string): Promise<VoiceBasedChannel | null> {
  const channel = await client.channels.fetch(channelId).catch(() => null)
  return isVoiceChannelType(channel) ? channel : null
}
