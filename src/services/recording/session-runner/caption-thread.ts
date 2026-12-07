import { SpeakerWebhookManager } from '@/services/discord/speaker-webhook.js'
import { speakerAvatar } from '@/services/recording/session-runner/speakers.js'
import type { TranscriptFinalEvent } from '@/services/recording/recording-session.js'
import type { DiscordRest } from '@/clients/discord/rest/rest.js'
import type { Logger } from '@/clients/logger/logger.js'

/** Discord per-message character cap. */
const DISCORD_MESSAGE_MAX_CHARS = 2000
/**
 * Silence after which the next utterance starts a new paragraph. A genuine pause is a natural break and keeps a
 * multi-hour transcript readable; well above `utteranceEndMs` so ordinary between-sentence gaps keep accumulating.
 */
const PARAGRAPH_GAP_MS = 15_000
/** Close a paragraph before it reaches Discord's 2000-char cap, so appending never truncates mid-paragraph. */
const PARAGRAPH_MAX_CHARS = 1900

/** Join two caption fragments with a single space, tolerating an empty left side. */
function joinCaption(left: string, right: string): string {
  return left ? `${left} ${right}` : right
}

/** Hard-truncate to Discord's per-message char cap. Trailing ellipsis when cut. */
function truncateForDiscord(content: string): string {
  if (content.length <= DISCORD_MESSAGE_MAX_CHARS) return content
  return content.slice(0, DISCORD_MESSAGE_MAX_CHARS - 1) + '…'
}

/** A speaker's in-progress thread paragraph — one Discord message that consecutive finals accumulate into. */
interface OpenParagraph {
  /** The Discord message backing this paragraph. */
  messageId: string
  /** Finalized text committed so far. */
  committed: string
  /** Last time this paragraph was posted to or edited, for the silence gap. */
  lastActivityAt: number
}

export interface CaptionThreadParams {
  recordingId: string
  rest: DiscordRest
  /** The thread's parent channel, where the speaker webhooks live. */
  textChannelId: string
  /** The recording thread, once there is one. */
  threadId: () => string | null
  logger: Logger
}

/**
 * The live captions in the recording thread, and the bot's own messages there.
 *
 * Each speaker posts via their own webhook (their name + avatar appear as the chat author), so Discord auto-groups
 * consecutive messages from the same speaker under a single header. A speaker holds one OPEN PARAGRAPH: a single
 * message that consecutive finals are appended into by editing, rather than one message per final. Clearing the slot on
 * every final would turn a monologue split into 30 finals into 30 messages — past Discord's ~5-per-5s ceiling, where
 * 429s silently drop lines (#11).
 */
export class CaptionThread {
  private webhookManager: SpeakerWebhookManager | null = null
  /** Captions posted as the bot, which a speaker's webhook cannot edit. */
  private readonly botCaptionIds = new Set<string>()
  private openParagraphs = new Map<string, OpenParagraph>()
  /**
   * Id of the most recent message WE posted to the thread, across all speakers. A paragraph may only be appended to
   * while it is still the last message — otherwise the appended text renders above newer messages, out of order.
   */
  private lastPostedMessageId: string | null = null
  /**
   * Per-speaker async queue. Serializes a speaker's caption posts and edits, so the post that opens a paragraph resolves
   * (and writes its message id) before the edit that appends the next line fires.
   */
  private speakerOpQueue = new Map<string, Promise<void>>()

  constructor(private readonly params: CaptionThreadParams) {}

  /**
   * Make the per-speaker webhook manager. It posts nothing itself; a speaker's webhook is made on their first caption.
   * init() sweeps stale `cfg-resesh-rec-*` webhooks a crashed session left, freeing slots under Discord's
   * 15-per-channel cap.
   */
  openWebhooks(): void {
    const { rest, textChannelId, recordingId, logger } = this.params
    this.webhookManager = new SpeakerWebhookManager(rest, textChannelId, recordingId, logger)
    void this.webhookManager.init()
  }

  /**
   * Land the final transcript: appended to the speaker's open paragraph while it is still the thread's last message and
   * has room, else posted as a new one.
   *
   * Why a paragraph rather than one POST per line: Discord rate-limits messages per channel (~5 per 5s) and caps them
   * at 2000 chars, so a message per line gets 429'd and drops lines. `enqueueSpeakerOp` serializes per speaker so an
   * edit can never race the post that created the message it edits.
   */
  postFinal(event: TranscriptFinalEvent): void {
    if (!this.params.threadId()) return
    const text = event.transcript.trim()
    if (!text) return

    this.enqueueSpeakerOp(event.speakerId, async () => {
      const para = this.openParagraphs.get(event.speakerId)
      if (para && this.canContinueParagraph(para, text)) {
        para.committed = joinCaption(para.committed, text)
        para.lastActivityAt = Date.now()
        await this.editCaption(event.speakerId, para.messageId, para.committed)
        return
      }
      await this.openParagraphWith(event.speakerId, event.speakerName, text, text)
    })
  }

  /**
   * End every speaker's open paragraph, so the first words after a Resume start a new message. The close is queued
   * behind each speaker's pending ops: a caption already in flight when the pause came settles in the old message.
   */
  closeParagraphs(): void {
    for (const speakerId of this.speakerOpQueue.keys()) {
      this.enqueueSpeakerOp(speakerId, async () => {
        this.openParagraphs.delete(speakerId)
      })
    }
  }

  /**
   * Let every queued per-speaker op settle, so a late edit cannot fire against a deleted webhook. Answers how many
   * speakers had one.
   */
  async drain(): Promise<number> {
    await Promise.allSettled(Array.from(this.speakerOpQueue.values()))
    return this.speakerOpQueue.size
  }

  /** Delete the per-speaker webhooks this recording made, so none is left in the channel's list (15-cap globally). */
  async closeWebhooks(): Promise<void> {
    if (!this.webhookManager) return
    await this.webhookManager.cleanup()
    this.webhookManager = null
  }

  /** The parent channel's webhooks, sorted by owner. Null if the bot lacks MANAGE_WEBHOOKS. */
  async auditWebhooks() {
    return this.webhookManager?.audit() ?? null
  }

  /**
   * Delete stale `cfg-resesh-rec-*` webhooks (any recordingId != ours) in the parent channel. Leaves non-recording
   * ReSesh webhooks (e.g. future Chat in Character) and foreign integrations untouched.
   */
  async sweepWebhooks() {
    return (
      this.webhookManager?.sweepStale('manual') ?? {
        kept: 0,
        deleted: 0,
        otherReseshFeature: 0,
        foreign: 0,
        unavailable: true,
      }
    )
  }

  async postBotMessage(content: string): Promise<string | null> {
    const threadId = this.params.threadId()
    if (!threadId) return null
    try {
      return await this.params.rest.postMessage(threadId, { content })
    } catch (err) {
      this.params.logger.warn({ err, recordingId: this.params.recordingId }, 'bot-message caption post failed')
      return null
    }
  }

  /**
   * True while a paragraph may still absorb `addition`: it is still the last message in the thread, the speaker has not
   * gone quiet, and it has room.
   */
  private canContinueParagraph(para: OpenParagraph, addition: string): boolean {
    if (para.messageId !== this.lastPostedMessageId) return false
    if (Date.now() - para.lastActivityAt > PARAGRAPH_GAP_MS) return false
    return joinCaption(para.committed, addition).length <= PARAGRAPH_MAX_CHARS
  }

  /** Post a fresh message and make it the speaker's open paragraph, holding `committed`. */
  private async openParagraphWith(speakerId: string, speakerName: string, content: string, committed: string): Promise<void> {
    const newId = await this.postCaption(speakerId, speakerName, content)
    if (!newId) {
      // Post failed — drop the paragraph rather than keep editing a message
      // that may not exist.
      this.openParagraphs.delete(speakerId)
      return
    }
    this.openParagraphs.set(speakerId, {
      messageId: newId,
      committed,
      lastActivityAt: Date.now(),
    })
    this.lastPostedMessageId = newId
  }

  /**
   * Per-speaker serial queue. Ops for the same speaker run one at a time; different speakers run in parallel. Keeps
   * post-then-edit ordering for a single speaker without serializing the whole thread.
   */
  private enqueueSpeakerOp(speakerId: string, op: () => Promise<void>): void {
    const prev = this.speakerOpQueue.get(speakerId) ?? Promise.resolve()
    const next = prev.then(op, op).catch((err) =>
      this.params.logger.warn({ err, recordingId: this.params.recordingId, speakerId }, 'speaker op threw'),
    )
    this.speakerOpQueue.set(speakerId, next)
  }

  /**
   * Post a caption via the speaker's webhook when available; falls back to a bot message with an explicit `**Name:**`
   * prefix. Returns the new message id on success.
   */
  private async postCaption(speakerId: string, speakerName: string, content: string): Promise<string | null> {
    const threadId = this.params.threadId()
    if (!threadId) return null
    const webhook = await this.webhookManager?.getOrCreate(speakerId)
    const truncated = truncateForDiscord(content)
    if (webhook) {
      try {
        const avatarURL = await speakerAvatar(this.params.rest, speakerId).catch(() => null)
        const msg = await webhook.send({
          content: truncated,
          username: speakerName,
          avatarURL: avatarURL ?? undefined,
          threadId,
        })
        return msg.id
      } catch (err) {
        this.params.logger.warn(
          { err, recordingId: this.params.recordingId, speakerId },
          'webhook post failed — falling back to bot message',
        )
      }
    }
    // Bot-message fallback (no MANAGE_WEBHOOKS, webhook cap hit, or send error).
    const id = await this.postBotMessage(`**${speakerName}:** ${truncated}`)
    if (id) this.botCaptionIds.add(id)
    return id
  }

  /** Edit a previously-posted caption the way it was posted: a bot caption never through a webhook made since. */
  private async editCaption(speakerId: string, messageId: string, content: string): Promise<void> {
    const threadId = this.params.threadId()
    if (!threadId) return
    const truncated = truncateForDiscord(content)
    if (this.botCaptionIds.has(messageId)) return this.editBotMessage(messageId, truncated)
    const webhook = await this.webhookManager?.getOrCreate(speakerId)
    if (webhook) {
      try {
        await webhook.editMessage(messageId, { content: truncated, threadId })
        return
      } catch (err) {
        this.params.logger.warn(
          { err, recordingId: this.params.recordingId, speakerId, messageId },
          'webhook edit failed — falling back to channel.messages.edit',
        )
      }
    }
    await this.editBotMessage(messageId, truncated)
  }

  private async editBotMessage(messageId: string, content: string): Promise<void> {
    const threadId = this.params.threadId()
    if (!threadId) return
    try {
      await this.params.rest.editMessage(threadId, messageId, { content })
    } catch (err) {
      this.params.logger.warn({ err, recordingId: this.params.recordingId, messageId }, 'bot-message caption edit failed')
    }
  }
}
