import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js'
import type { DiscordRest } from '@/clients/discord/rest/rest.js'
import type { Logger } from '@/clients/logger/logger.js'
import type { ConsentThread } from '@/services/consent/consent-manager/consent-thread.js'

export interface ConsentPromptsParams {
  recordingId: string
  /** Encoded into each button's `custom_id`: see `ConsentManagerParams.buttonKey`. */
  buttonKey: string
  rest: DiscordRest
  textChannelId: string
  voiceChannelId: string | null
  thread: ConsentThread
  logger: Logger
  /** No prompt could reach the user, so they are declined and their audio stays off. */
  unreachable: (userId: string) => void
}

/** The consent prompts: the session-start announcement, and each late joiner's own prompt. */
export class ConsentPrompts {
  constructor(private readonly params: ConsentPromptsParams) {}

  /**
   * Post the session-start announcement INSIDE the recording thread (when
   * one was created). Discord drops its own "[bot] started a thread: ..."
   * system message in the parent channel automatically; the explicit
   * announcement in the parent would just duplicate that, so we post it
   * inside the thread instead — that's also where live captions and the
   * final mp3 land, so the message is collocated with the rest of the
   * session's surface.
   *
   * When thread creation failed earlier (`threadId === null`), fall back
   * to the parent channel so members still see the ping.
   *
   * CARRIES the 3-button consent row — this is the consent surface for
   * everyone in voice at start (issue #5). The invoker (when present) is
   * auto-consented but still gets a revoke button; everyone else opts in
   * here. Late joiners who weren't in voice at start get their own prompt
   * via `noteSpeaker`. Posted regardless of whether an invoker exists
   * (auto-started sessions have none). Returns the new message id — the
   * controller anchors the end-of-session "Back to Top" link on it.
   * Best-effort: a failure is logged, returns null, and doesn't abort the
   * session.
   */
  async postSessionStart(
    invokerUserId: string | null,
    threadId: string | null,
    transcription: boolean,
    memberIds: string[] = [],
  ): Promise<string | null> {
    const kindLabel = transcription ? 'session recording with live transcription' : 'session recording'
    // Mention everyone who was in voice at start so they get a Discord
    // notification pointing them at the private thread. The invoker (when
    // there is one — auto-started sessions have none) leads the mention
    // list; voice members follow in deduplicated order. With no invoker we
    // fall back to the voice members alone so non-speakers still get pinged
    // and the buttons-bearing announcement still posts (issue #5).
    const mentionIds = Array.from(
      new Set([invokerUserId, ...memberIds].filter((id): id is string => typeof id === 'string' && id.length > 0)),
    )
    const mentions = mentionIds.map((id) => `<@${id}>`).join(' ')
    // With mentions: "<@u1> <@u2> — starting a session recording." With
    // none (an auto-started session whose voice channel we couldn't read):
    // "Starting a session recording." — no dangling mention, still posts.
    const lead = mentions ? `${mentions} — s` : 'S'
    // Embed the 3-button consent row directly on the ping so everyone
    // sees the opt-in/opt-out controls without a separate per-member
    // prompt — including anyone already pre-consented via the
    // session-policy seed, who gets no prompt of their own and would
    // otherwise have no in-thread revoke button. Late joiners who weren't
    // in voice at start still get their own prompt via noteSpeaker().
    const content =
      `${lead}tarting a ${kindLabel}.\n\n` +
      '🔁 **Yes, and remember** — voice is captured for this session AND future sessions in this channel.\n' +
      '✅ **Yes, this time only** — voice is captured for this session only.\n' +
      "❌ **Skip my voice** — voice isn't captured; the session continues. Click again anytime to revoke."
    const components = this.buildButtons()
    const target = threadId ?? this.params.textChannelId
    try {
      // Return the message id — the session runner anchors the
      // end-of-session "Back to Top" link on this so users can jump
      // back to the start of a multi-hour transcript in one click.
      return await this.sendTo(target, content, components)
    } catch (err) {
      this.params.logger.warn(
        { err, invokerUserId, recordingId: this.params.recordingId, target },
        'session-start announcement failed',
      )
      return null
    }
  }

  /** Prompt a late joiner for their decision: in the thread, else the parent channel, mirrored into voice chat. */
  async request(userId: string): Promise<void> {
    const { textChannelId, voiceChannelId, thread, logger, recordingId } = this.params
    // Thread-creation window: a thread WILL exist but isn't wired in yet.
    // Queue this prompt instead of leaking it to the parent channel — it's
    // flushed into the thread (or the parent, if creation failed) once
    // setThreadId resolves. `pending` already holds the user (set by the
    // caller), so audio stays gated as redacted until they decide.
    if (thread.queuePrompt(userId)) return

    const content =
      `<@${userId}> 🎙 A session recording is in progress.\n\n` +
      '🔁 **Yes, and remember** — your voice is in the recording, transcript, and captions, AND skip ' +
      'this prompt for future sessions in this channel.\n' +
      '✅ **Yes, this time only** — your voice is in the recording, transcript, and captions, this session only.\n' +
      "❌ **Skip my voice** — your voice isn't captured; the session continues normally. Won't re-prompt.\n\n" +
      'You can change your choice any time while recording is live — in-session via these buttons, or ' +
      "anytime via your account's recording-consent page. Only audio you speak AFTER clicking is " +
      'captured; anything before is dropped at the gate and never stored.'
    const components = this.buildButtons()

    // Prefer the private thread: it's where the captions + mp3 + start
    // announcement live, so the prompt is collocated with the artifact
    // the user is consenting to be in. Add the user to the thread first
    // so they can see + interact with the prompt — private-thread
    // messages are invisible to non-members. Falls back to the parent
    // text channel on any thread error (creation failed, perm missing,
    // member-add rejected, etc.) so the prompt always reaches them.
    const sent = await this.tryPostToThread(userId, content, components)
    if (!sent) {
      try {
        await this.sendTo(textChannelId, content, components)
      } catch (err) {
        logger.error({ err, userId, recordingId }, 'consent prompt failed')
        // Can't prompt — default to declined so audio stays off.
        this.params.unreachable(userId)
        return
      }
    }

    // Split-channel mirror (dr#4): the primary prompt lives with the
    // transcript (thread / parent text channel), but a late joiner is
    // looking at the VOICE channel. Mirror the prompt there with a link
    // over to the thread. Best-effort — a mirror failure never changes
    // consent state; the primary prompt (or its own failure handling
    // above) already decided that.
    if (voiceChannelId && voiceChannelId !== textChannelId) {
      const destination = thread.id ?? textChannelId
      const voiceContent =
        `<@${userId}> 🎙 A session recording is in progress in this channel.\n` +
        `Live transcript + details: <#${destination}> — you can answer here or there.`
      try {
        await this.sendTo(voiceChannelId, voiceContent, components)
      } catch (err) {
        logger.warn(
          { err, userId, voiceChannelId, recordingId },
          'voice-channel consent mirror failed — primary prompt already posted',
        )
      }
    }

    // No auto-decline timeout. The user can click Allow / Opt Out any
    // time during the session — pending stays pending (i.e. audio gated
    // as redacted) until they explicitly decide. An auto-decline window
    // would silently flip a "not yet decided" user to declined, which
    // surfaces as "I clicked Allow and nothing happened" when the click
    // lands just after the window elapses.
  }

  private buildButtons(): ActionRowBuilder<ButtonBuilder>[] {
    const { buttonKey } = this.params
    // Three-button consent layout. `buttonKey` is installationId in
    // CFG-hosted (matches the RecordingConsent FK) and the local
    // recordingId in self-host (matches the gateway-side handler).
    //
    // Order = visual weight:
    //   1. "Yes, and remember"   PRIMARY  — Success/green, default action
    //   2. "Yes, this time only" SECONDARY — Primary/blue
    //   3. "Skip my voice"       TERTIARY  — Danger/red
    //
    // core-server's handleConsentButton already routes the three customId
    // prefixes (`consent_remember:`, `consent:`, `decline:`) — only the
    // remember variant writes persistent opt-in via recordInSessionOptIn.
    return [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`consent_remember:${buttonKey}`)
          .setLabel('Yes, and remember')
          .setStyle(ButtonStyle.Success)
          .setEmoji('🔁'),
        new ButtonBuilder()
          .setCustomId(`consent:${buttonKey}`)
          .setLabel('Yes, this time only')
          .setStyle(ButtonStyle.Primary)
          .setEmoji('✅'),
        new ButtonBuilder()
          .setCustomId(`decline:${buttonKey}`)
          .setLabel('Skip my voice')
          .setStyle(ButtonStyle.Danger)
          .setEmoji('❌'),
      ),
    ]
  }

  /**
   * Try to post the consent prompt inside the recording thread. Adds the
   * user to the (private) thread first so they can see + click. Returns
   * true on success, false on any failure (caller falls back to the
   * parent channel).
   */
  private async tryPostToThread(
    userId: string,
    content: string,
    components: ActionRowBuilder<ButtonBuilder>[],
  ): Promise<boolean> {
    const { thread } = this.params
    if (!thread.id) return false
    try {
      // Add the user first so they can see + click the prompt — private-
      // thread messages are invisible to non-members. Delegated so the
      // "already added" bookkeeping lives in one place; it swallows its own
      // failures (user left the guild, no ManageThreads), which drops us to
      // the parent-channel fallback rather than failing the consent flow.
      await thread.ensureMember(userId)
      await this.params.rest.postMessage(thread.id, { content, components: components.map((row) => row.toJSON()) })
      return true
    } catch (err) {
      this.params.logger.warn(
        { err, userId, threadId: thread.id },
        'consent prompt thread post failed — falling back to parent channel',
      )
      return false
    }
  }

  private async sendTo(
    channelId: string,
    content: string,
    components: ActionRowBuilder<ButtonBuilder>[],
  ): Promise<string> {
    return this.params.rest.postMessage(channelId, { content, components: components.map((row) => row.toJSON()) })
  }
}
