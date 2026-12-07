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
 * (gateway.ts, services/voice/voice-capture/voice-capture.ts), the MP3 uploads, and the button
 * handlers (they run only self-hosted: hosted, core-server receives a
 * persona's clicks).
 *
 * A failure the caller can act on is a {@link DiscordRestError} carrying
 * Discord's HTTP status and JSON error code, however the call travelled.
 */

import type { Client } from 'discord.js'
import type { CoreServerClient } from '@/clients/core-server/core-server.js'
import { DirectDiscordRest } from '@/clients/discord/rest/direct.js'
import { RelayDiscordRest } from '@/clients/discord/rest/relay.js'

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

/** The relay when the worker is hosted by core-server, discord.js otherwise. */
export function createDiscordRest(client: Client, core: CoreServerClient): DiscordRest {
  return core.enabled ? new RelayDiscordRest(core) : new DirectDiscordRest(client)
}
