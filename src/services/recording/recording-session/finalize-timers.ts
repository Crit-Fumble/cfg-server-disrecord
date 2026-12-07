import type { DeepgramStreamingClient } from '@/clients/deepgram/deepgram.js'
import type { Logger } from '@/clients/logger/logger.js'
import { DEEPGRAM_STREAM_TUNING } from '@/config/deepgram-stream.js'

export interface FinalizeTimersParams {
  /** The speaker's live Deepgram stream, if one is open. */
  stream: (userId: string) => DeepgramStreamingClient | undefined
  logger: Logger | null
}

/**
 * Per-speaker delayed-Finalize timers. Discord's voice receiver only
 * emits opus frames while a user is actively speaking — during silence
 * NO frames flow to Deepgram, so Deepgram's `utterance_end_ms` (which
 * measures silence WITHIN the audio stream) never trips, and the
 * utterance stays open across arbitrary wall-clock silence.
 * The next speech burst from the same user (potentially minutes
 * later) gets appended to the same utterance.
 *
 * We close the loop by scheduling a Finalize when Discord's
 * `speaking end` fires. Two cancel conditions:
 *
 *   1. SAME user speaks again within the window  → cancel (continuation)
 *   2. ANOTHER user takes the floor              → fire immediately
 *      (turn-taking — another speaker grabbing the floor is the natural
 *      end of the previous speaker's sentence)
 *
 * Calling Finalize doesn't distort timing: Deepgram emits the pending
 * final with the original word timestamps from when the audio arrived.
 */
export class FinalizeTimers {
  private readonly pending = new Map<string, NodeJS.Timeout>()

  constructor(private readonly params: FinalizeTimersParams) {}

  /**
   * `userId` starts speaking:
   *   - SAME user speaking again → cancel their pending finalize (continuation)
   *   - DIFFERENT user taking the floor → fire OTHER speakers' pending
   *     finalizes immediately (their sentence naturally ends when someone
   *     else starts talking).
   */
  takeFloor(userId: string): void {
    const myTimer = this.pending.get(userId)
    if (myTimer) {
      clearTimeout(myTimer)
      this.pending.delete(userId)
    }
    for (const [otherUserId, timer] of this.pending) {
      clearTimeout(timer)
      this.pending.delete(otherUserId)
      const otherStream = this.params.stream(otherUserId)
      if (otherStream && !otherStream.closed) {
        try {
          otherStream.finalize()
        } catch (err) {
          this.params.logger?.warn({ err, otherUserId }, 'turn-take finalize threw')
        }
      }
    }
  }

  /**
   * `userId` stopped speaking: a Deepgram Finalize after utteranceEndMs of wall-clock silence, so Deepgram emits a
   * real final for this utterance even if the speaker never speaks again (no audio = no Deepgram-side silence
   * detection). Cancelled when they speak again, or fired early when another speaker takes the floor.
   */
  schedule(userId: string): void {
    const stream = this.params.stream(userId)
    if (!stream || stream.closed) return
    const existing = this.pending.get(userId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.pending.delete(userId)
      const s = this.params.stream(userId)
      if (s && !s.closed) {
        try {
          s.finalize()
        } catch (err) {
          this.params.logger?.warn({ err, userId }, 'silence-window finalize threw')
        }
      }
    }, DEEPGRAM_STREAM_TUNING.utteranceEndMs)
    timer.unref()
    this.pending.set(userId, timer)
  }

  /** Clear every pending finalize: the stop finalizes each open stream itself. */
  clearAll(): void {
    for (const timer of this.pending.values()) clearTimeout(timer)
    this.pending.clear()
  }
}
