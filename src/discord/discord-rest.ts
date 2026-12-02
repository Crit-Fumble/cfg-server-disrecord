/**
 * The worker's Discord REST calls, behind one small interface.
 *
 * CFG-hosted, they go to core-server's relay (POST /api/v1/recording/discord,
 * with the worker's JWT), so core-server rate-limits them with the rest of the
 * platform's Discord traffic. Self-hosted, there is no core-server and they go
 * straight to Discord through discord.js. Which one is picked once, at boot,
 * by {@link createDiscordRest}; no caller branches on it.
 *
 * Stays direct either way: the gateway and the voice connection
 * (discord-gateway.ts, voice-capture.ts), the MP3 uploads, and the button
 * handlers (they run only self-hosted: hosted, core-server receives a
 * persona's clicks).
 *
 * A failure the caller can act on is a {@link DiscordRestError} carrying
 * Discord's HTTP status and JSON error code, however the call travelled.
 */

import { ChannelType, DiscordAPIError, RESTJSONErrorCodes, type Client, type TextChannel } from 'discord.js'
import { DiscordRelayError, type CoreServerClient } from '../phone-home/core-client.js'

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
  ) {
    super(message)
    this.name = 'DiscordRestError'
  }
}

/** What a channel read tells the worker: which guild it belongs to, and what kind it is. */
export interface ChannelInfo {
  /** Null for a channel outside any guild (a DM). */
  guildId: string | null
  /** Discord's channel type; null when the answer carried none. */
  type: number | null
}

/** A thread the worker just made. */
export interface CreatedThread {
  id: string
  type: number
}

/** The one thread the worker makes: private, so only the call's members see the recording. */
export interface PrivateThreadOptions {
  name: string
  /** Minutes of inactivity before Discord archives it. */
  autoArchiveDuration: number
  /** `false` keeps members from inviting others (needs ManageThreads); absent leaves Discord's default. */
  invitable?: false
}

/** The words of a bot message, and the button rows under it (Discord's JSON, as `.toJSON()` gives it). */
export interface MessageBody {
  content: string
  components?: unknown[]
}

/** A user as a caption shows them: a name, and the avatar to put beside it. */
export interface UserProfile {
  /** Their global display name, or their username when they have none. */
  displayName: string
  /** A 128px PNG; the default avatar for a user who has set none. */
  avatarUrl: string
}

export interface DiscordRest {
  /**
   * Read a channel or thread by id. Resolves null when it is gone or hidden
   * (Discord's 10003 Unknown Channel or 50001 Missing Access, or no answer at
   * all); throws {@link DiscordRestError} for any other failure.
   */
  readChannel(channelId: string): Promise<ChannelInfo | null>

  /**
   * Make a private thread under `channelId`. There is no way to ask for a
   * public one: a recording is never posted outside a private thread.
   * Throws {@link DiscordRestError} when Discord refuses (no permission, say).
   */
  createPrivateThread(channelId: string, options: PrivateThreadOptions): Promise<CreatedThread>

  /** Add a member to a thread, which lets them see a private one. */
  addThreadMember(threadId: string, userId: string): Promise<void>

  /**
   * The names of the active threads under `channelId`, to keep a new thread's
   * name apart from theirs. Throws {@link DiscordRestError} when they cannot
   * be listed, and the caller names the thread without a suffix.
   */
  activeThreadNames(channelId: string): Promise<string[]>

  /**
   * Post a message as the bot into a channel or thread; resolves its id.
   * Throws {@link DiscordRestError} when it cannot be posted.
   */
  postMessage(channelId: string, body: MessageBody): Promise<string>

  /**
   * Edit one of the bot's own messages. Throws {@link DiscordRestError} when
   * the message is gone or is not the bot's.
   */
  editMessage(channelId: string, messageId: string, body: MessageBody): Promise<void>

  /**
   * A guild member's display name: their nickname, then their global display
   * name, then their username. Null when none of them is set. Throws
   * {@link DiscordRestError} when the member cannot be read (they left, say).
   */
  memberDisplayName(guildId: string, userId: string): Promise<string | null>

  /** A user's global name and avatar. Throws {@link DiscordRestError} when they cannot be read. */
  readUser(userId: string): Promise<UserProfile>
}

/** Where Discord serves avatars from. */
const CDN = 'https://cdn.discordapp.com'

/** The avatar of a user who has set none: one of six, picked from their id. */
function defaultAvatarUrl(userId: string): string {
  const index = /^\d+$/.test(userId) ? Number((BigInt(userId) >> 22n) % 6n) : 0
  return `${CDN}/embed/avatars/${index}.png`
}

/** Discord's answers for a channel that is gone or that the bot cannot see. */
const UNREADABLE_CODES: ReadonlySet<unknown> = new Set([
  RESTJSONErrorCodes.UnknownChannel,
  RESTJSONErrorCodes.MissingAccess,
])

/** The calls straight to Discord, through discord.js. */
export class DirectDiscordRest implements DiscordRest {
  constructor(private readonly client: Client) {}

  async readChannel(channelId: string): Promise<ChannelInfo | null> {
    try {
      const channel = await this.client.channels.fetch(channelId)
      if (!channel) return null
      return { guildId: 'guildId' in channel ? channel.guildId : null, type: channel.type }
    } catch (err) {
      if (err instanceof DiscordAPIError && UNREADABLE_CODES.has(err.code)) return null
      throw err
    }
  }

  /** The parent as a text channel, the only kind that has threads to make or list. */
  private async parent(channelId: string): Promise<TextChannel> {
    const channel = await this.client.channels.fetch(channelId)
    if (!channel) throw new DiscordRestError('thread parent not found', RESTJSONErrorCodes.UnknownChannel, 404)
    return channel as TextChannel
  }

  async createPrivateThread(channelId: string, options: PrivateThreadOptions): Promise<CreatedThread> {
    const thread = await (await this.parent(channelId)).threads.create({
      name: options.name,
      autoArchiveDuration: options.autoArchiveDuration,
      type: ChannelType.PrivateThread,
      ...(options.invitable === false ? { invitable: false } : {}),
    })
    return { id: thread.id, type: thread.type }
  }

  async addThreadMember(threadId: string, userId: string): Promise<void> {
    const thread = await this.client.channels.fetch(threadId)
    if (!thread?.isThread()) throw new DiscordRestError('thread not found', RESTJSONErrorCodes.UnknownChannel, 404)
    await thread.members.add(userId)
  }

  async activeThreadNames(channelId: string): Promise<string[]> {
    const active = await (await this.parent(channelId)).threads.fetchActive()
    return active.threads.map((t) => t.name)
  }

  async postMessage(channelId: string, body: MessageBody): Promise<string> {
    const channel = await this.client.channels.fetch(channelId)
    if (!channel?.isSendable()) throw new DiscordRestError('channel not sendable', RESTJSONErrorCodes.UnknownChannel, 404)
    const message = await channel.send({ content: body.content, components: body.components as never })
    return message.id
  }

  async editMessage(channelId: string, messageId: string, body: MessageBody): Promise<void> {
    const channel = await this.client.channels.fetch(channelId)
    const message =
      channel?.isTextBased() && 'messages' in channel ? await channel.messages.fetch(messageId).catch(() => null) : null
    if (!message?.editable) throw new DiscordRestError('message not found', RESTJSONErrorCodes.UnknownMessage, 404)
    await message.edit({ content: body.content, components: body.components as never })
  }

  async memberDisplayName(guildId: string, userId: string): Promise<string | null> {
    const guild = await this.client.guilds.fetch(guildId)
    const member = await guild.members.fetch(userId)
    return member.displayName || null
  }

  async readUser(userId: string): Promise<UserProfile> {
    const user = await this.client.users.fetch(userId)
    return {
      displayName: user.displayName || user.username,
      avatarUrl: user.displayAvatarURL({ size: 128, extension: 'png' }),
    }
  }
}

/** The calls through core-server's relay. */
export class RelayDiscordRest implements DiscordRest {
  constructor(private readonly core: CoreServerClient) {}

  /**
   * One relayed call. The relay answers 200 with Discord's own status and body,
   * so a 400 or more there is Discord's failure; the relay's own refusals
   * (403, 404, 429, 502, 503) arrive as a {@link DiscordRelayError}.
   */
  private async call(op: string, fields: Record<string, unknown>): Promise<unknown> {
    let result
    try {
      result = await this.core.relayDiscord(op, fields)
    } catch (err) {
      if (err instanceof DiscordRelayError) {
        throw new DiscordRestError(err.message, null, err.status, err.retryAfterSec)
      }
      throw err
    }
    if (result.status >= 400) {
      const body = result.body as { code?: unknown; message?: unknown } | null
      const code = typeof body?.code === 'number' ? body.code : null
      const message = typeof body?.message === 'string' ? body.message : `Discord answered ${result.status}`
      throw new DiscordRestError(`${op}: ${message}`, code, result.status)
    }
    return result.body
  }

  async readChannel(channelId: string): Promise<ChannelInfo | null> {
    try {
      const channel = (await this.call('channel.read', { channelId })) as {
        guild_id?: unknown
        type?: unknown
      } | null
      if (!channel) return null
      return {
        guildId: typeof channel.guild_id === 'string' ? channel.guild_id : null,
        type: typeof channel.type === 'number' ? channel.type : null,
      }
    } catch (err) {
      if (err instanceof DiscordRestError && err.code !== null && UNREADABLE_CODES.has(err.code)) return null
      throw err
    }
  }

  async createPrivateThread(channelId: string, options: PrivateThreadOptions): Promise<CreatedThread> {
    const thread = (await this.call('thread.create', {
      channelId,
      name: options.name,
      type: ChannelType.PrivateThread,
      autoArchiveDuration: options.autoArchiveDuration,
      ...(options.invitable === false ? { invitable: false } : {}),
    })) as { id?: unknown; type?: unknown } | null
    if (typeof thread?.id !== 'string') throw new DiscordRestError('thread.create: the answer has no thread id', null, null)
    return { id: thread.id, type: typeof thread.type === 'number' ? thread.type : ChannelType.PrivateThread }
  }

  async addThreadMember(threadId: string, userId: string): Promise<void> {
    await this.call('thread.member.add', { threadId, userId })
  }

  async activeThreadNames(channelId: string): Promise<string[]> {
    const answer = (await this.call('threads.active', { channelId })) as { names?: unknown } | null
    if (!Array.isArray(answer?.names)) throw new DiscordRestError('threads.active: the answer has no names', null, null)
    return answer.names.filter((name): name is string => typeof name === 'string')
  }

  async postMessage(channelId: string, body: MessageBody): Promise<string> {
    const message = (await this.call('message.post', { channelId, ...body })) as { id?: unknown } | null
    if (typeof message?.id !== 'string') throw new DiscordRestError('message.post: the answer has no message id', null, null)
    return message.id
  }

  async editMessage(channelId: string, messageId: string, body: MessageBody): Promise<void> {
    await this.call('message.edit', { channelId, messageId, ...body })
  }

  async memberDisplayName(guildId: string, userId: string): Promise<string | null> {
    const member = (await this.call('member.read', { guildId, userId })) as {
      nick?: unknown
      user?: { global_name?: unknown; username?: unknown } | null
    } | null
    for (const name of [member?.nick, member?.user?.global_name, member?.user?.username]) {
      if (typeof name === 'string' && name) return name
    }
    return null
  }

  async readUser(userId: string): Promise<UserProfile> {
    const user = (await this.call('user.read', { userId })) as {
      username?: unknown
      global_name?: unknown
      avatar?: unknown
    } | null
    const named = [user?.global_name, user?.username].find((n): n is string => typeof n === 'string' && n !== '')
    if (!named) throw new DiscordRestError('user.read: the answer has no name', null, null)
    return {
      displayName: named,
      avatarUrl:
        typeof user?.avatar === 'string' && user.avatar
          ? `${CDN}/avatars/${userId}/${user.avatar}.png?size=128`
          : defaultAvatarUrl(userId),
    }
  }
}

/** The relay when the worker is hosted by core-server, discord.js otherwise. */
export function createDiscordRest(client: Client, core: CoreServerClient): DiscordRest {
  return core.enabled ? new RelayDiscordRest(core) : new DirectDiscordRest(client)
}
