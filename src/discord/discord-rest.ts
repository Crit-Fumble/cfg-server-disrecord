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

import {
  ChannelType,
  DiscordAPIError,
  RESTJSONErrorCodes,
  type Client,
  type Message,
  type TextChannel,
  type Webhook,
} from 'discord.js'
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
    /** Why the relay refused to carry the call; null when Discord itself answered. */
    public readonly relayReason: string | null = null,
  ) {
    super(message)
    this.name = 'DiscordRestError'
  }
}

/** What a channel read tells the worker: which guild it belongs to, and what kind it is. */
export interface ChannelInfo {
  /** Null for a channel outside any guild (a DM), and for one the relay says is not in the recording's guild. */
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

/** A webhook in a channel: enough to send through it or delete it. */
export interface WebhookRef {
  id: string
  name: string
  /** What sending needs; null for a webhook another integration made, which the bot cannot send through. */
  token: string | null
}

/** A message sent through a webhook, as the speaker it speaks for. */
export interface WebhookMessage {
  content: string
  /** The name shown as the author. */
  username: string
  /** The avatar shown beside it; absent keeps the webhook's own. */
  avatarUrl?: string
  /** Send into this thread under the webhook's channel. */
  threadId: string
}

export interface DiscordRest {
  /** True while calls are being held back by a rate limit: a caption that is not final yet is skipped, not queued. */
  readonly limited: boolean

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

  /** Whether one of the bot's own messages still carries buttons. Throws {@link DiscordRestError} when it is gone. */
  messageHasButtons(channelId: string, messageId: string): Promise<boolean>

  /**
   * A guild member's display name: their nickname, then their global display
   * name, then their username. Null when none of them is set. Throws
   * {@link DiscordRestError} when the member cannot be read (they left, say).
   */
  memberDisplayName(guildId: string, userId: string): Promise<string | null>

  /** A user's global name and avatar. Throws {@link DiscordRestError} when they cannot be read. */
  readUser(userId: string): Promise<UserProfile>

  /** Every webhook in a text channel. Throws {@link DiscordRestError} without ManageWebhooks. */
  listWebhooks(channelId: string): Promise<WebhookRef[]>

  /** Make a webhook in a text channel. Throws {@link DiscordRestError} at the channel's webhook cap, or without ManageWebhooks. */
  createWebhook(channelId: string, name: string, reason: string): Promise<WebhookRef>

  /** Delete a webhook. Throws {@link DiscordRestError} when it is already gone. */
  deleteWebhook(webhook: WebhookRef, reason: string): Promise<void>

  /** Send a message through a webhook; resolves its id. Throws {@link DiscordRestError} when Discord refuses it. */
  executeWebhook(webhook: WebhookRef, message: WebhookMessage): Promise<string>

  /** Edit a message the webhook sent. Throws {@link DiscordRestError} when it is gone. */
  editWebhookMessage(webhook: WebhookRef, messageId: string, edit: { content: string; threadId: string }): Promise<void>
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
  /** discord.js holds its own calls back. */
  readonly limited = false
  /** The discord.js webhooks listed or made so far, which are what send and delete. */
  private readonly webhooks = new Map<string, Webhook>()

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

  /** One of the bot's own messages. */
  private async ownMessage(channelId: string, messageId: string): Promise<Message> {
    const channel = await this.client.channels.fetch(channelId)
    const message =
      channel?.isTextBased() && 'messages' in channel ? await channel.messages.fetch(messageId).catch(() => null) : null
    if (!message?.editable) throw new DiscordRestError('message not found', RESTJSONErrorCodes.UnknownMessage, 404)
    return message
  }

  async editMessage(channelId: string, messageId: string, body: MessageBody): Promise<void> {
    const message = await this.ownMessage(channelId, messageId)
    await message.edit({ content: body.content, components: body.components as never })
  }

  async messageHasButtons(channelId: string, messageId: string): Promise<boolean> {
    return (await this.ownMessage(channelId, messageId)).components.length > 0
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

  private remember(webhook: Webhook): WebhookRef {
    this.webhooks.set(webhook.id, webhook)
    return { id: webhook.id, name: webhook.name, token: webhook.token ?? null }
  }

  /** The discord.js webhook for a ref: the one listed or made, else fetched by its id and token. */
  private async webhook(ref: WebhookRef): Promise<Webhook> {
    return this.webhooks.get(ref.id) ?? this.client.fetchWebhook(ref.id, ref.token ?? undefined)
  }

  async listWebhooks(channelId: string): Promise<WebhookRef[]> {
    const webhooks = await (await this.parent(channelId)).fetchWebhooks()
    return Array.from(webhooks.values(), (w) => this.remember(w))
  }

  async createWebhook(channelId: string, name: string, reason: string): Promise<WebhookRef> {
    return this.remember(await (await this.parent(channelId)).createWebhook({ name, reason }))
  }

  async deleteWebhook(webhook: WebhookRef, reason: string): Promise<void> {
    await (await this.webhook(webhook)).delete(reason)
    this.webhooks.delete(webhook.id)
  }

  async executeWebhook(webhook: WebhookRef, message: WebhookMessage): Promise<string> {
    const sent = await (await this.webhook(webhook)).send({
      content: message.content,
      username: message.username,
      avatarURL: message.avatarUrl,
      threadId: message.threadId,
    })
    return sent.id
  }

  async editWebhookMessage(
    webhook: WebhookRef,
    messageId: string,
    edit: { content: string; threadId: string },
  ): Promise<void> {
    await (await this.webhook(webhook)).editMessage(messageId, edit)
  }
}

/** The longest a call waits out a rate limit (the relay counts by the minute); a longer one fails. */
const MAX_LIMIT_WAIT_SEC = 60

/** How long a channel, member or user read is kept: captions ask for the same few over and over. */
const READ_KEPT_MS = 5 * 60_000

/** The calls through core-server's relay. */
export class RelayDiscordRest implements DiscordRest {
  private limitedUntil = 0
  private readonly reads = new Map<string, { at: number; value: Promise<unknown> }>()

  constructor(private readonly core: CoreServerClient) {}

  get limited(): boolean {
    return Date.now() < this.limitedUntil
  }

  /**
   * A relayed call that waits out a rate limit and is sent once more: a limited
   * call was never carried out, so nothing is posted twice.
   */
  private async call(op: string, fields: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.send(op, fields)
    } catch (err) {
      const wait = err instanceof DiscordRestError && err.status === 429 ? err.retryAfterSec : null
      if (wait === null) throw err
      this.limitedUntil = Math.max(this.limitedUntil, Date.now() + wait * 1000)
      if (wait > MAX_LIMIT_WAIT_SEC) throw err
      await new Promise((resolve) => setTimeout(resolve, wait * 1000))
      return this.send(op, fields)
    }
  }

  /** The answer of a read made in the last few minutes, else a new one. An empty or failed read is not kept. */
  private kept<T>(key: string, read: () => Promise<T | null>): Promise<T | null> {
    const last = this.reads.get(key)
    if (last && Date.now() - last.at < READ_KEPT_MS) return last.value as Promise<T | null>
    const value = read()
    const entry = { at: Date.now(), value }
    this.reads.set(key, entry)
    const forget = () => {
      if (this.reads.get(key) === entry) this.reads.delete(key)
    }
    void value.then((v) => (v === null ? forget() : undefined), forget)
    return value
  }

  /**
   * One relayed call. The relay answers 200 with Discord's own status and body,
   * so a 400 or more there is Discord's failure; the relay's own refusals
   * (403, 404, 429, 502, 503) arrive as a {@link DiscordRelayError}.
   */
  private async send(op: string, fields: Record<string, unknown>): Promise<unknown> {
    let result
    try {
      result = await this.core.relayDiscord(op, fields)
    } catch (err) {
      if (err instanceof DiscordRelayError) {
        throw new DiscordRestError(err.message, null, err.status, err.retryAfterSec, err.reason)
      }
      throw err
    }
    if (result.status >= 400) {
      const body = result.body as { code?: unknown; message?: unknown; retry_after?: unknown } | null
      const code = typeof body?.code === 'number' ? body.code : null
      const message = typeof body?.message === 'string' ? body.message : `Discord answered ${result.status}`
      const retryAfter = typeof body?.retry_after === 'number' && body.retry_after > 0 ? body.retry_after : null
      throw new DiscordRestError(`${op}: ${message}`, code, result.status, retryAfter)
    }
    return result.body
  }

  readChannel(channelId: string): Promise<ChannelInfo | null> {
    return this.kept(`channel:${channelId}`, () => this.fetchChannel(channelId))
  }

  private async fetchChannel(channelId: string): Promise<ChannelInfo | null> {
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
      if (!(err instanceof DiscordRestError)) throw err
      if (err.code !== null && UNREADABLE_CODES.has(err.code)) return null
      // The relay reads only the recording's own guild: a channel it refuses is another guild's, whichever one.
      if (err.relayReason === 'outside_recording') return { guildId: null, type: null }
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

  async messageHasButtons(channelId: string, messageId: string): Promise<boolean> {
    const message = (await this.call('message.read', { channelId, messageId })) as { components?: unknown } | null
    return Array.isArray(message?.components) && message.components.length > 0
  }

  memberDisplayName(guildId: string, userId: string): Promise<string | null> {
    return this.kept(`member:${guildId}:${userId}`, () => this.fetchMemberName(guildId, userId))
  }

  private async fetchMemberName(guildId: string, userId: string): Promise<string | null> {
    const member = (await this.call('member.read', { guildId, userId })) as {
      nick?: unknown
      user?: { global_name?: unknown; username?: unknown } | null
    } | null
    for (const name of [member?.nick, member?.user?.global_name, member?.user?.username]) {
      if (typeof name === 'string' && name) return name
    }
    return null
  }

  readUser(userId: string): Promise<UserProfile> {
    return this.kept(`user:${userId}`, () => this.fetchUser(userId)) as Promise<UserProfile>
  }

  private async fetchUser(userId: string): Promise<UserProfile> {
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

  async listWebhooks(channelId: string): Promise<WebhookRef[]> {
    const webhooks = await this.call('webhooks.list', { channelId })
    if (!Array.isArray(webhooks)) throw new DiscordRestError('webhooks.list: the answer is not a list', null, null)
    return webhooks.flatMap((w: { id?: unknown; name?: unknown; token?: unknown } | null) =>
      typeof w?.id === 'string' ? [{ id: w.id, name: typeof w.name === 'string' ? w.name : '', token: tokenOf(w) }] : [],
    )
  }

  async createWebhook(channelId: string, name: string, _reason: string): Promise<WebhookRef> {
    // The relay's webhook.create takes a name only: the audit-log reason stays with the direct path.
    const webhook = (await this.call('webhook.create', { channelId, name })) as {
      id?: unknown
      name?: unknown
      token?: unknown
    } | null
    if (typeof webhook?.id !== 'string') throw new DiscordRestError('webhook.create: the answer has no webhook id', null, null)
    return { id: webhook.id, name, token: tokenOf(webhook) }
  }

  async deleteWebhook(webhook: WebhookRef, reason: string): Promise<void> {
    await this.call('webhook.delete', { webhookId: webhook.id, reason })
  }

  async executeWebhook(webhook: WebhookRef, message: WebhookMessage): Promise<string> {
    const sent = (await this.call('webhook.execute', {
      webhookId: webhook.id,
      webhookToken: webhook.token,
      threadId: message.threadId,
      content: message.content,
      username: message.username,
      ...(message.avatarUrl ? { avatarUrl: message.avatarUrl } : {}),
    })) as { id?: unknown } | null
    if (typeof sent?.id !== 'string') throw new DiscordRestError('webhook.execute: the answer has no message id', null, null)
    return sent.id
  }

  async editWebhookMessage(
    webhook: WebhookRef,
    messageId: string,
    edit: { content: string; threadId: string },
  ): Promise<void> {
    await this.call('webhook.message.edit', {
      webhookId: webhook.id,
      webhookToken: webhook.token,
      messageId,
      threadId: edit.threadId,
      content: edit.content,
    })
  }
}

/** The token of a webhook as Discord's JSON gives it; null when it carries none. */
function tokenOf(webhook: { token?: unknown }): string | null {
  return typeof webhook.token === 'string' && webhook.token ? webhook.token : null
}

/** The relay when the worker is hosted by core-server, discord.js otherwise. */
export function createDiscordRest(client: Client, core: CoreServerClient): DiscordRest {
  return core.enabled ? new RelayDiscordRest(core) : new DirectDiscordRest(client)
}
