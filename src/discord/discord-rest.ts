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
   * name apart from theirs. Null when this path cannot list them, so the
   * caller names the thread without a suffix.
   */
  activeThreadNames(channelId: string): Promise<string[] | null>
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

  /** The relay has no op to list a channel's threads. */
  async activeThreadNames(): Promise<null> {
    return null
  }
}

/** The relay when the worker is hosted by core-server, discord.js otherwise. */
export function createDiscordRest(client: Client, core: CoreServerClient): DiscordRest {
  return core.enabled ? new RelayDiscordRest(core) : new DirectDiscordRest(client)
}
