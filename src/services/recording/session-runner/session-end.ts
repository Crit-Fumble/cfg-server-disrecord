/**
 * The worker owns the end of the session (cfg-server-disrecord#74).
 *
 * Three things decide a recording is over without the platform saying so, and all three live with the worker because it
 * is the one IN the voice channel:
 *
 *   - **Empty channel.** Humans gone for {@link EMPTY_PROMPT_AFTER_MS} → an
 *     end prompt in the thread; gone for {@link EMPTY_END_AFTER_MS} → stop.
 *     A rejoin cancels both. Bots never count as company.
 *   - **Scheduled end.** `scheduledEndAt` (from the platform's calendar) →
 *     the same prompt; unanswered for {@link END_PROMPT_TIMEOUT_MS} it ends
 *     ONLY if the channel is empty by then. A full table that ignores the
 *     prompt keeps recording, and the worker looks again every
 *     {@link END_PROMPT_RECHECK_MS} — the first look that finds the channel
 *     empty ends it (owner decision 2026-08-29). The button never expires.
 *   - **Bot disconnected.** A human removing the bot from voice is an
 *     instruction; the recording ends the normal way (the runner's VoiceCapture callback).
 *
 * The prompt is addressed to the host/GM (the invoker) and carries one button, `End recording`. It ends the RECORDING;
 * ending the game session or the Discord event stays a human act on the platform side (owner decision 2026-08-29 — no
 * auto-ending of Discord events at this phase). Self-host: the click reaches this process over the gateway. CFG-hosted:
 * Discord delivers it to the platform's interactions endpoint instead, which stops the recording over the control API —
 * so the button works in both modes without the worker needing to know which one it is in.
 */

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
  type Client,
  type Interaction,
} from 'discord.js'
import { humanMemberIds } from '@/services/voice/voice-capture/membership.js'
import { readVoiceChannel } from '@/clients/discord/voice-channel.js'
import type { LifecycleTimings, SessionStatus, StopReason } from '@/services/recording/session-runner/params.js'
import type { DiscordRest } from '@/clients/discord/rest/rest.js'
import type { Logger } from '@/clients/logger/logger.js'

/**
 * Empty-channel timeline (owner decision 2026-08-29): post the end prompt after 5 minutes with no humans, end the
 * recording after 10. Long enough that a whole-table wifi blip or a bio break does not end a session; short enough that
 * an empty channel is never recorded (and billed) for an hour.
 */
const EMPTY_PROMPT_AFTER_MS = 5 * 60_000
const EMPTY_END_AFTER_MS = 10 * 60_000
/**
 * How long a prompt posted for a scheduled/event end waits for a click before the worker decides for itself — and it
 * only decides "end" when the channel is empty at that point. See the file doc.
 */
const END_PROMPT_TIMEOUT_MS = 10 * 60_000
/**
 * After an unanswered prompt found people still present: how often to look again. Each look re-reads the channel over
 * REST rather than trusting the last gateway delta, so a missed voice-state event cannot keep an empty channel
 * recording.
 */
const END_PROMPT_RECHECK_MS = 5 * 60_000
/** `setTimeout` overflows past this and fires immediately — clamp long waits. */
const MAX_TIMER_MS = 2 ** 31 - 1

/** What put the end prompt on screen. Decides its wording and its timeout. */
export type EndPromptTrigger = 'channel-empty' | 'scheduled-end' | 'event-ended'

const END_PROMPT_TEXT: Record<EndPromptTrigger, string> = {
  'channel-empty': 'Looks like everyone has left. Session over?',
  'scheduled-end': 'The scheduled end time has passed. Session over?',
  'event-ended': 'The Discord event has ended. Session over?',
}

const END_RESOLVED_TEXT: Record<StopReason, string> = {
  'channel-empty': 'Recording ended — everyone left.',
  'scheduled-end': 'Recording ended — the scheduled end time passed and nobody kept it going.',
  'event-ended': 'Recording ended — the Discord event ended.',
  'bot-disconnected': 'Recording ended — the bot was disconnected from voice.',
  'insufficient-coins': 'Recording ended — out of Crit Coins.',
  'user-button': 'Recording ended.',
  'control-stop': 'Recording ended.',
  shutdown: 'Recording ended.',
}

type TimerName = 'emptyPromptTimer' | 'emptyEndTimer' | 'scheduledEndTimer' | 'promptTimeoutTimer'

export interface SessionEndParams {
  recordingId: string
  client: Client
  rest: DiscordRest
  voiceChannelId: string
  /** Where the prompt goes when there is no thread. */
  textChannelId: string
  /** Same key the consent buttons use: installationId CFG-hosted (what the platform's handler expects), else the recordingId. */
  buttonKey: string
  /** The host/GM the prompt is addressed to, when known. */
  invokerUserId?: string
  scheduledEndAt?: Date | null
  timings?: LifecycleTimings
  /** The recording thread, once there is one. */
  threadId: () => string | null
  status: () => SessionStatus
  /** End the recording. The runner's stop is re-entrant-safe, and the first reason wins. */
  stop: (reason: StopReason) => void
  logger: Logger
}

/** When a recording ends without the platform saying so: the empty channel, the scheduled end and the end prompt. */
export class SessionEnd {
  /** Humans in the channel per the last occupancy report; null = never reported. */
  private humansPresent: number | null = null
  private emptyPromptTimer: NodeJS.Timeout | null = null
  private emptyEndTimer: NodeJS.Timeout | null = null
  private scheduledEndTimer: NodeJS.Timeout | null = null
  private promptTimeoutTimer: NodeJS.Timeout | null = null
  /** Armed once an unanswered prompt found people present; looks again on a cadence. */
  private promptRecheckTimer: NodeJS.Timeout | null = null
  /** The live end prompt, if one is on screen. Cleared once it is resolved. */
  private prompt: { messageId: string; channelId: string; trigger: EndPromptTrigger } | null = null
  /** Gateway listener for the end button (self-host delivery). Detached at the end. */
  private buttonHandler: ((interaction: Interaction) => void) | null = null
  private readonly recordingId: string
  private readonly logger: Logger

  constructor(private readonly params: SessionEndParams) {
    this.recordingId = params.recordingId
    this.logger = params.logger
  }

  /** Humans in the channel per the last report, and whether a prompt is on screen: for `describe()`. */
  get state(): { humansPresent: number | null; endPromptPosted: boolean } {
    return { humansPresent: this.humansPresent, endPromptPosted: this.prompt != null }
  }

  /**
   * Once the recording runs: who is here now, and when the table should end. The end button's gateway listener is
   * attached whatever the mode; in CFG-hosted the click never arrives here (Discord delivers it to the platform's
   * interactions endpoint), so it is simply a listener that never fires. Seeded from a REST read rather than the
   * gateway cache so an uncached channel reads as "empty" only when it really is.
   */
  async arm(): Promise<void> {
    this.buttonHandler = (interaction) => this.onInteraction(interaction)
    this.params.client.on('interactionCreate', this.buttonHandler)
    this.onOccupancy(await this.humanVoiceMemberIds())
    this.armScheduledEnd()
  }

  /**
   * Lifecycle first when a recording stops: no timer may fire a second stop mid-pipeline, and the end prompt (if one is
   * up) says what happened while the gateway is still connected to say it.
   */
  async end(reason: StopReason): Promise<void> {
    this.clearTimers()
    this.detach()
    await this.resolvePrompt(reason)
  }

  /**
   * Post the end prompt — `Session over? [End recording]` — into the thread (or the text channel when there is no
   * thread). One prompt at a time: a second trigger while one is on screen is a no-op, so the channel-empty and
   * scheduled-end paths cannot stack messages.
   *
   * The platform relays "the Discord event ended" through the control API (`POST /v1/recordings/:id/prompt-end`). A
   * scheduled-end or event-ended prompt arms {@link END_PROMPT_TIMEOUT_MS}; the channel-empty one does not — its end is
   * the empty clock itself.
   */
  async promptEnd(trigger: EndPromptTrigger): Promise<void> {
    const status = this.params.status()
    if (status !== 'recording' && status !== 'paused') return
    if (this.prompt) return
    const channelId = this.params.threadId() ?? this.params.textChannelId
    try {
      // Addressed to the host/GM when we know them (the invoker, or the auto-start host) — the prompt is theirs to
      // answer. Everyone in the thread still sees it.
      const mention = this.params.invokerUserId ? `<@${this.params.invokerUserId}> ` : ''
      const messageId = await this.params.rest.postMessage(channelId, {
        content: `${mention}${END_PROMPT_TEXT[trigger]}`,
        components: this.buttons(),
      })
      this.prompt = { messageId, channelId, trigger }
      this.logger.info({ recordingId: this.recordingId, trigger, messageId }, 'end prompt posted')
    } catch (err) {
      this.logger.warn({ err, recordingId: this.recordingId, trigger }, 'end prompt post failed')
      return
    }
    if (trigger === 'channel-empty') return
    const timeoutMs = this.params.timings?.promptTimeoutMs ?? END_PROMPT_TIMEOUT_MS
    this.clearTimer('promptTimeoutTimer')
    this.promptTimeoutTimer = this.after(timeoutMs, () => void this.onPromptTimeout(trigger))
  }

  /** Occupancy report from VoiceCapture (and the REST seed in {@link arm}). */
  onOccupancy(humanIds: string[]): void {
    const status = this.params.status()
    if (status === 'stopping' || status === 'stopped' || status === 'failed') return
    const before = this.humansPresent
    this.humansPresent = humanIds.length
    if (humanIds.length > 0) {
      if (before === 0 || this.emptyEndTimer) {
        this.logger.info({ recordingId: this.recordingId, humans: humanIds.length }, 'channel occupied again — empty clock cancelled')
      }
      this.clearTimer('emptyPromptTimer')
      this.clearTimer('emptyEndTimer')
      if (this.prompt?.trigger === 'channel-empty') {
        const prompt = this.prompt
        this.prompt = null
        void this.editMessage(prompt.channelId, prompt.messageId, "Someone's back — recording continues.", [])
      }
      return
    }
    // Empty. Arm the clock once; repeated "still empty" reports (mute/deafen churn from nobody, cache refreshes) must
    // not push the deadline out.
    if (this.emptyEndTimer) return
    const promptMs = this.params.timings?.emptyPromptMs ?? EMPTY_PROMPT_AFTER_MS
    const endMs = this.params.timings?.emptyEndMs ?? EMPTY_END_AFTER_MS
    this.logger.info({ recordingId: this.recordingId, promptMs, endMs }, 'channel empty — end clock armed')
    this.emptyPromptTimer = this.after(promptMs, () => {
      this.emptyPromptTimer = null
      void this.promptEnd('channel-empty')
    })
    this.emptyEndTimer = this.after(endMs, () => {
      this.emptyEndTimer = null
      this.logger.info({ recordingId: this.recordingId }, 'channel empty for the full window — ending')
      this.params.stop('channel-empty')
    })
  }

  /**
   * The prompt went unanswered. End only if nobody is left — a table that is still talking past its scheduled end has
   * answered by staying. Otherwise say so, leave the button up (it never expires), and look again every {@link
   * END_PROMPT_RECHECK_MS}; the first look that finds the channel empty ends the recording.
   */
  private async onPromptTimeout(trigger: EndPromptTrigger): Promise<void> {
    this.promptTimeoutTimer = null
    if (!this.prompt || this.prompt.trigger !== trigger) return
    if (this.humansPresent === 0) {
      this.logger.info({ recordingId: this.recordingId, trigger }, 'end prompt unanswered and channel empty — ending')
      this.params.stop(trigger)
      return
    }
    this.logger.info(
      { recordingId: this.recordingId, trigger, humansPresent: this.humansPresent },
      'end prompt unanswered but people are still here — recording continues, looking again on a cadence',
    )
    await this.editPrompt('Still recording — press **End recording** when you are done.', this.buttons())
    const recheckMs = this.params.timings?.promptRecheckMs ?? END_PROMPT_RECHECK_MS
    this.clearRecheck()
    const timer = setInterval(() => void this.recheckAfterPrompt(trigger), recheckMs)
    timer.unref()
    this.promptRecheckTimer = timer
  }

  /**
   * One look after an unanswered prompt. Reads the channel's own member list (not the last occupancy report) so a
   * missed gateway event cannot keep an empty channel recording, feeds the result through the normal occupancy path,
   * and ends the recording if nobody is there.
   */
  private async recheckAfterPrompt(trigger: EndPromptTrigger): Promise<void> {
    const status = this.params.status()
    if (status !== 'recording' && status !== 'paused') {
      this.clearRecheck()
      return
    }
    const humans = await this.humanVoiceMemberIds()
    this.onOccupancy(humans)
    if (humans.length > 0) {
      this.logger.info({ recordingId: this.recordingId, trigger, humans: humans.length }, 'post-prompt look: people still here')
      return
    }
    this.logger.info({ recordingId: this.recordingId, trigger }, 'post-prompt look found the channel empty — ending')
    this.clearRecheck()
    this.params.stop(trigger)
  }

  private clearRecheck(): void {
    if (this.promptRecheckTimer) clearInterval(this.promptRecheckTimer)
    this.promptRecheckTimer = null
  }

  private armScheduledEnd(): void {
    const at = this.params.scheduledEndAt
    if (!at) return
    const delay = at.getTime() - Date.now()
    if (!Number.isFinite(delay) || delay <= 0) {
      this.logger.info({ recordingId: this.recordingId, scheduledEndAt: at.toISOString() }, 'scheduled end already passed at start — ignored')
      return
    }
    this.scheduledEndTimer = this.after(Math.min(delay, MAX_TIMER_MS), () => {
      this.scheduledEndTimer = null
      void this.promptEnd('scheduled-end')
    })
  }

  private buttonCustomId(): string {
    return `end_recording:${this.params.buttonKey}`
  }

  private buttons(): unknown[] {
    return [
      new ActionRowBuilder<ButtonBuilder>()
        .addComponents(
          new ButtonBuilder()
            .setCustomId(this.buttonCustomId())
            .setLabel('End recording')
            .setStyle(ButtonStyle.Danger)
            .setEmoji('⏹️'),
        )
        .toJSON(),
    ]
  }

  /** Gateway delivery of the end button (self-host). */
  private onInteraction(interaction: Interaction): void {
    if (!interaction.isButton() || interaction.customId !== this.buttonCustomId()) return
    void this.handleClick(interaction)
  }

  private async handleClick(interaction: ButtonInteraction): Promise<void> {
    const status = this.params.status()
    if (status === 'stopping' || status === 'stopped') {
      await interaction.reply({ content: 'This recording is already ending.', flags: MessageFlags.Ephemeral }).catch(() => undefined)
      return
    }
    const member = interaction.member as { displayName?: string } | null
    const name = member?.displayName || interaction.user.displayName || interaction.user.username
    this.logger.info({ recordingId: this.recordingId, userId: interaction.user.id }, 'end button clicked — ending recording')
    // One call acks the click AND rewrites the prompt, so the button is gone before the (minutes-long) stop pipeline
    // runs.
    await interaction
      .update({ content: `Recording ended by ${name}.`, components: [] })
      .catch((err) => this.logger.warn({ err, recordingId: this.recordingId }, 'end button ack failed'))
    this.prompt = null
    this.params.stop('user-button')
  }

  /**
   * Rewrite a live end prompt to say how the recording actually ended — but only if nobody beat us to it. The
   * platform's own click handler resolves the message (CFG-hosted) before stopping us over the control API, and its
   * "ended by <name>" is the better text; a message with no components left is one that has already been resolved.
   */
  private async resolvePrompt(reason: StopReason): Promise<void> {
    const prompt = this.prompt
    if (!prompt) return
    this.prompt = null
    if (!(await this.params.rest.messageHasButtons(prompt.channelId, prompt.messageId))) return
    await this.params.rest.editMessage(prompt.channelId, prompt.messageId, {
      content: END_RESOLVED_TEXT[reason],
      components: [],
    })
  }

  private async editPrompt(content: string, components: unknown[]): Promise<void> {
    const prompt = this.prompt
    if (!prompt) return
    await this.editMessage(prompt.channelId, prompt.messageId, content, components)
  }

  private async editMessage(channelId: string, messageId: string, content: string, components: unknown[]): Promise<void> {
    try {
      await this.params.rest.editMessage(channelId, messageId, { content, components })
    } catch (err) {
      this.logger.warn({ err, recordingId: this.recordingId, messageId }, 'end prompt edit failed (best-effort)')
    }
  }

  private after(ms: number, fn: () => void): NodeJS.Timeout {
    const t = setTimeout(fn, ms)
    t.unref()
    return t
  }

  private clearTimer(name: TimerName): void {
    const t = this[name]
    if (t) clearTimeout(t)
    this[name] = null
  }

  private clearTimers(): void {
    this.clearTimer('emptyPromptTimer')
    this.clearTimer('emptyEndTimer')
    this.clearTimer('scheduledEndTimer')
    this.clearTimer('promptTimeoutTimer')
    this.clearRecheck()
  }

  private detach(): void {
    if (!this.buttonHandler) return
    this.params.client.off('interactionCreate', this.buttonHandler)
    this.buttonHandler = null
  }

  /** Humans in the recorded channel — the seed for the empty clock. */
  private async humanVoiceMemberIds(): Promise<string[]> {
    const { client } = this.params
    try {
      const channel = await readVoiceChannel(client, this.params.voiceChannelId)
      return channel ? humanMemberIds(channel.members).filter((id) => id !== client.user?.id) : []
    } catch {
      return [] // a start never fails on who is in the room
    }
  }
}
