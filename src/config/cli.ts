/** The `disrecord` command's settings: which control server it drives, and what `start` asks for. */

/** The control server on this machine, and the token it wants. */
export function controlTarget(): { url: string; token?: string } {
  const port = process.env.CONTROL_PORT ?? '8080'
  return { url: `http://127.0.0.1:${port}`, token: process.env.CONTROL_TOKEN || undefined }
}

/** The recording `start` asks for. */
export function startRequest(): { guildId?: string; voiceChannelId?: string; textChannelId?: string } {
  return {
    guildId: process.env.START_GUILD_ID,
    voiceChannelId: process.env.START_VOICE_CHANNEL_ID,
    textChannelId: process.env.START_TEXT_CHANNEL_ID,
  }
}
