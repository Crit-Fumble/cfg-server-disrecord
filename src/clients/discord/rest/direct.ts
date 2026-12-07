import {
  ChannelType,
  DiscordAPIError,
  RESTJSONErrorCodes,
  type Client,
  type Message,
  type TextChannel,
  type Webhook,
} from 'discord.js'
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

/** The calls straight to Discord, through discord.js. */
export class DirectDiscordRest implements DiscordRest {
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
