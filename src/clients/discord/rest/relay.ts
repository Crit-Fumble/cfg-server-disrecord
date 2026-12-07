import { ChannelType } from 'discord.js'
import { type CoreServerClient } from '@/clients/core-server/core-server.js'
import { DiscordRelayError } from '@/clients/core-server/payloads.js'
import { DiscordRestError, UNREADABLE_CODES } from '@/clients/discord/rest/errors.js'
import type {
  ChannelInfo,
  CreatedThread,
  DiscordRest,
  MessageBody,
  PrivateThreadOptions,
  UserProfile,
  WebhookMessage,
  WebhookRef,
} from '@/clients/discord/rest/rest.js'

/** Where Discord serves avatars from. */
const CDN = 'https://cdn.discordapp.com'

/** The avatar of a user who has set none: one of six, picked from their id. */
function defaultAvatarUrl(userId: string): string {
  const index = /^\d+$/.test(userId) ? Number((BigInt(userId) >> 22n) % 6n) : 0
  return `${CDN}/embed/avatars/${index}.png`
}

/** The longest a call waits out a rate limit (the relay counts by the minute); a longer one fails. */
const MAX_LIMIT_WAIT_SEC = 60

/** How long a channel, member or user read is kept: captions ask for the same few over and over. */
const READ_KEPT_MS = 5 * 60_000

/** The calls through core-server's relay. */
export class RelayDiscordRest implements DiscordRest {
  private readonly reads = new Map<string, { at: number; value: Promise<unknown> }>()

  constructor(private readonly core: CoreServerClient) {}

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
