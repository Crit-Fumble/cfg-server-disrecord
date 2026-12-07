import { ActiveTimeMeter } from '@/services/recording/active-time-meter.js'
import type { StopReason } from '@/services/recording/session-runner/params.js'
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
  /** Tell the table, in the recording thread. */
  notify: (content: string) => Promise<unknown>
  /** End the recording. The runner's stop is re-entrant-safe. */
  stop: (reason: StopReason) => void
  logger: Logger
}

/**
 * One CFG-hosted recording's billing: the pause-aware `server_uptime` tick, the `transcription` surcharge tick, and the
 * graceful stop when the member runs out of Crit-Coin (#120). The worker reports minutes; core prices them from the
 * session's persisted size (cfg-core-server#305).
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
   * Whether this session incurs the separate `transcription` surcharge tick. True only when CFG-hosted AND the session
   * runs on the platform Deepgram key (`effectiveMode === 'platform'`). Core prices the surcharge; the worker only
   * signals that it applies.
   */
  private transcriptionBilled = false
  /**
   * Flipped true the first time a transcript event arrives. Gates the transcription surcharge tick alongside
   * {@link transcriptionBilled} — if the platform Deepgram grant fails (or any other reason transcription silently
   * breaks), no captions ever flow and the user is NOT charged the surcharge. If transcription delivers at any point in
   * the session, the full session bills at the surcharge rate (lenient: they got value).
   */
  private transcriptionDelivered = false

  constructor(private readonly params: BillingClockParams) {}

  /**
   * Arm the periodic CT billing tick. Pause-aware via the meter, which banks only ACTIVE (un-paused) time: a tick that
   * lands during a pause bills exactly the active window that preceded the pause (possibly a full interval), and a tick
   * during recording bills active-up-to-now. Paused time is never billed and active time is never discarded.
   *
   * Two ticks ride the SAME cadence: the `server_uptime` tick (always, when CFG-hosted — the skill-server container's
   * by-instance-size uptime) and the `transcription` surcharge tick (only when `transcriptionBilled`).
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

  /** A transcript arrived: from now on the surcharge, when it applies, is billed. */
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
   * Post the billing tick(s) for `minutes` of active (non-paused) recording. Always posts the `server_uptime` tick
   * (skill-server container uptime, billed by instance size); additionally posts a separate itemized `transcription`
   * surcharge tick when this session runs on the platform Deepgram key (`transcriptionBilled`).
   *
   * The `server_uptime` tick is AWAITED so a mid-session insufficient-Crit-Coin 402 triggers a graceful stop (#120). The
   * `transcription` surcharge tick is intentionally NOT awaited and NEVER drives the stop: only the unified server-uptime
   * axis is the dunning signal (a transcription-only shortfall still produced a recording the user can keep).
   */
  async postTicks(minutes: number, final: boolean): Promise<void> {
    const cfg = this.params.cfg
    if (!cfg) return
    const suffix = final ? `final ${minutes.toFixed(1)} min` : `${minutes.toFixed(1)} min`
    // Transcription tick is gated on both INTENT (transcriptionBilled, set at
    // start from `effectiveMode === 'platform'`) AND DELIVERY
    // (transcriptionDelivered, flipped the first time a transcript event
    // arrives). If the platform grant fails or Deepgram is otherwise broken,
    // no transcripts flow, transcriptionDelivered stays false, and the
    // surcharge is never posted — the user only pays server_uptime.
    // Fire-and-forget: a transcription 402 must NOT stop the recording.
    if (this.transcriptionBilled && this.transcriptionDelivered) {
      void this.params.core.postBillingTick({
        resourceType: 'transcription',
        minutes,
        label: `Live Transcription: ${suffix}`,
      })
    }
    // Server-uptime tick: AWAITED, and it is the ONLY tick whose 402 stops the
    // recording. A 402 here means the user is out of Crit-Coin → graceful stop.
    const { insufficientCoins } = await this.params.core.postBillingTick({
      resourceType: 'server_uptime',
      minutes,
      label: `Recording Server (${cfg.size}): ${suffix}`,
    })
    if (insufficientCoins) await this.outOfCoins()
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
