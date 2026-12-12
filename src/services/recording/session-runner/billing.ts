import { ActiveTimeMeter } from '@/services/recording/active-time-meter.js'
import type { StopReason } from '@/services/recording/session-runner/params.js'
import type { SentAudio } from '@/services/recording/recording-session/recording-session.js'
import type { CoreServerClient } from '@/clients/core-server/core-server.js'
import type { CfgHostedConfig } from '@/config/standalone.js'
import type { Logger } from '@/clients/logger/logger.js'

/** Periodic CT billing tick cadence. 15 min matches core-server's uptime-tick cadence. */
const BILLING_TICK_MINUTES = 15

export interface BillingClockParams {
  recordingId: string
  /** CFG-hosted config. Absent ⇒ self-host, which bills nothing. */
  cfg?: CfgHostedConfig
  core: CoreServerClient
  /** Take what was sent to Deepgram since the last call: the transcription tick's amount. */
  takeSentAudio: () => SentAudio
  /** Tell the table, in the recording thread. */
  notify: (content: string) => Promise<unknown>
  /** End the recording. The runner's stop is re-entrant-safe. */
  stop: (reason: StopReason) => void
  logger: Logger
}

/**
 * One CFG-hosted recording's billing: the pause-aware `server_uptime` tick, the `transcription` tick, and the graceful
 * stop when the member runs out of Crit-Coin. The worker reports amounts and core prices them: uptime from the session's
 * size, transcription from the seconds of audio sent to Deepgram.
 */
export class BillingClock {
  /** Billing-tick timer — only armed when `cfg` is present. */
  private timer: NodeJS.Timeout | null = null
  /**
   * Once-flag for the mid-session insufficient-Crit-Coin graceful stop (#120). Set the first time a `server_uptime`
   * tick comes back 402, so the user gets exactly ONE "out of Crit-Coin" channel message and exactly ONE stop(), even
   * though stop() itself posts a final billing tick that would also 402.
   */
  private insufficientStopFired = false
  /**
   * Tracks ACTIVE (un-paused) time for the billing tick, so a tick boundary that lands during a pause never discards
   * the active sub-window (see {@link ActiveTimeMeter}).
   */
  private readonly meter = new ActiveTimeMeter()
  /**
   * Whether this session posts the `transcription` tick: only when CFG-hosted AND on the platform Deepgram key
   * (`effectiveMode === 'platform'`).
   */
  private transcriptionBilled = false
  /**
   * Flipped true the first time a transcript arrives. Until then the seconds sent are held, not posted: a session whose
   * transcription is broken is never charged for it, and one that delivers late is charged for everything it sent.
   */
  private transcriptionDelivered = false
  /**
   * Seconds a `transcription` tick failed to deliver (network error or a non-2xx that is not a 402), held for the
   * next tick (#141). Without this the speech was transcribed, billed to nobody, and paid for by the platform.
   */
  private pendingTranscription: SentAudio | null = null

  constructor(private readonly params: BillingClockParams) {}

  /**
   * Arm the periodic CT billing tick. Pause-aware via the meter, which banks only ACTIVE (un-paused) time: a tick that
   * lands during a pause bills exactly the active window that preceded the pause (possibly a full interval), and a tick
   * during recording bills active-up-to-now. Paused time is never billed and active time is never discarded.
   *
   * Two ticks ride the SAME cadence: the `server_uptime` tick (always, when CFG-hosted) and the `transcription` tick
   * (only when `transcriptionBilled`).
   */
  start(transcriptionBilled: boolean): void {
    this.transcriptionBilled = transcriptionBilled
    if (!this.params.cfg) return
    this.meter.start(Date.now())
    const timer = setInterval(() => {
      const minutes = this.meter.flushMinutes(Date.now())
      // postTicks is async (it awaits the server_uptime tick to detect
      // a 402 → graceful stop, #120); fire-and-forget from the timer callback.
      if (minutes > 0) void this.postTicks(minutes, false)
    }, BILLING_TICK_MINUTES * 60_000)
    timer.unref()
    this.timer = timer
  }

  pause(): void {
    this.meter.pause(Date.now())
  }

  resume(): void {
    this.meter.resume(Date.now())
  }

  /** A transcript arrived: from now on the audio sent, when it is billed at all, is posted. */
  noteTranscript(): void {
    this.transcriptionDelivered = true
  }

  /** Stop the billing timer and post a final partial-minute tick. */
  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (!this.params.cfg) return
    const finalMinutes = this.meter.flushMinutes(Date.now())
    if (finalMinutes > 0) await this.postTicks(finalMinutes, true)
  }

  /**
   * Post the billing tick(s): always `server_uptime`, for `minutes` of active (non-paused) recording, and `transcription`
   * for the audio sent to Deepgram since the last tick, if any.
   *
   * The `server_uptime` tick is AWAITED so a mid-session insufficient-Crit-Coin 402 triggers a graceful stop. The
   * `transcription` tick is intentionally NOT awaited and NEVER drives the stop: only uptime is the dunning signal (a
   * transcription-only shortfall still produced a recording the user can keep).
   */
  async postTicks(minutes: number, final: boolean): Promise<void> {
    const cfg = this.params.cfg
    if (!cfg) return
    const suffix = final ? `final ${minutes.toFixed(1)} min` : `${minutes.toFixed(1)} min`
    if (this.transcriptionBilled && this.transcriptionDelivered) void this.postTranscription(final)
    // Server-uptime tick: AWAITED, and it is the ONLY tick whose 402 stops the
    // recording. A 402 here means the user is out of Crit-Coin → graceful stop.
    const { insufficientCoins } = await this.params.core.postBillingTick({
      resourceType: 'server_uptime',
      minutes,
      label: `Recording Server (${cfg.size}): ${suffix}`,
    })
    if (insufficientCoins) await this.outOfCoins()
  }

  /**
   * Fire-and-forget: a transcription 402 must NOT stop the recording.
   *
   * A tick that fails to reach core (network error or a non-2xx that is not a 402) hands its seconds to the next tick
   * (#141), so the platform still gets paid for the speech it did transcribe. A 402 is the one failure that is dropped:
   * the member is out of Crit-Coin, re-posting the same amount would only fail again (see the issue's "nor re-bills").
   */
  private async postTranscription(final: boolean): Promise<void> {
    const taken = this.params.takeSentAudio()
    const sent = mergeSentAudio(this.pendingTranscription, taken)
    const minutes = sent.speakers.reduce((total, { seconds }) => total + seconds, 0) / 60
    if (minutes === 0) return
    const label = `Live Transcription: ${final ? 'final ' : ''}${minutes.toFixed(1)} min of speech`
    const { speakers, keyterms } = sent
    const { insufficientCoins, delivered } = await this.params.core
      .postBillingTick({ resourceType: 'transcription', minutes, speakers, keyterms, label })
      .catch((err: unknown) => {
        this.params.logger.warn({ err }, 'transcription tick threw')
        return { insufficientCoins: false, delivered: false }
      })
    if (insufficientCoins) {
      // 402: the member is out of Crit-Coin. Never re-bill, never stop (only server_uptime stops).
      this.pendingTranscription = null
      return
    }
    if (delivered === false) this.pendingTranscription = sent
    else this.pendingTranscription = null
  }

  /** Mid-session insufficient-Crit-Coin graceful stop (#120), once: see {@link insufficientStopFired}. */
  private async outOfCoins(): Promise<void> {
    if (this.insufficientStopFired) return
    this.insufficientStopFired = true
    this.params.logger.warn({ recordingId: this.params.recordingId }, 'out of Crit-Coin — stopping recording (#120)')
    // Best-effort user-facing notice in the thread.
    await this.params.notify('Out of Crit-Coin — recording ended.')
    // stop() is re-entrant-safe; fire-and-forget so this tick's caller (the awaited server_uptime POST inside stop()'s
    // final tick, OR the periodic timer) returns promptly rather than awaiting the whole mix/upload/post pipeline.
    this.params.stop('insufficient-coins')
  }
}

/**
 * Combine the seconds a failed tick held with what was sent since, summing each speaker's seconds in first-seen order
 * (#141). `keyterms` stays true if either stream asked for them, because the retried post asks for them too.
 */
function mergeSentAudio(held: SentAudio | null, taken: SentAudio): SentAudio {
  if (!held) return taken
  const seconds = new Map<string, number>()
  for (const { speakerId, seconds: speakerSeconds } of [...held.speakers, ...taken.speakers]) {
    seconds.set(speakerId, (seconds.get(speakerId) ?? 0) + speakerSeconds)
  }
  return {
    speakers: [...seconds].map(([speakerId, speakerSeconds]) => ({ speakerId, seconds: speakerSeconds })),
    keyterms: held.keyterms || taken.keyterms,
  }
}
