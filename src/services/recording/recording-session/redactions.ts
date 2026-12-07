import type { TranscriptFinalEvent } from '@/types/captions.js'

/**
 * Seconds of silence before a non-consenter's next burst is treated as a
 * new redaction run (and gets its own `[redacted]` marker). Tuned to
 * match Discord's typical speaker-end debounce (~1-2s) plus headroom —
 * anything inside this window collapses to the existing marker.
 */
const REDACTION_COALESCE_SEC = 10

export interface RedactionsParams {
  /** Hand a placeholder to the session's transcript callback. */
  emit: (event: TranscriptFinalEvent) => Promise<void>
  /** The session clock, in seconds since its first speaker. */
  nowSec: () => number
}

/**
 * The turns of speakers who have not consented. Each run of their speech becomes one `[redacted]` placeholder
 * instead of a transcript, and never opens a Deepgram stream.
 */
export class Redactions {
  /**
   * Speakers whose current turn is being redacted (not transcribed). Set on
   * onSpeakerStart for a non-consenter, consumed on onSpeakerEnd to emit
   * exactly one placeholder. `sawData` gates the placeholder so start-then-
   * immediate-end glitches don't emit empty redacted markers.
   */
  private readonly inFlight = new Map<string, { sawData: boolean; startSec: number }>()

  /**
   * Last `[redacted]` emit timestamp per speaker, in session seconds. Used
   * to coalesce a single human "speech run" — Discord fires speaker-end on
   * every brief pause, which would emit one `[redacted]` line per burst
   * (visible as `[redacted]: [redacted]\n[redacted]: [redacted]\n…` in the
   * thread). We suppress redundant markers within `REDACTION_COALESCE_SEC`
   * of the previous one so callers see one line per actual run of speech.
   */
  private readonly lastEmitSec = new Map<string, number>()

  constructor(private readonly params: RedactionsParams) {}

  /** A non-consenter starts a turn. A turn already open keeps its start. */
  begin(userId: string): void {
    if (!this.inFlight.has(userId)) {
      this.inFlight.set(userId, { sawData: false, startSec: this.params.nowSec() })
    }
  }

  /** Real audio arrived in the speaker's open turn, so its end emits the placeholder. */
  noteData(userId: string): void {
    const turn = this.inFlight.get(userId)
    if (turn) turn.sawData = true
  }

  /** Forget the speaker's open turn, with no placeholder. */
  drop(userId: string): void {
    this.inFlight.delete(userId)
  }

  /** Forget every open turn, with no placeholder: nothing heard in a pause is marked. */
  dropAll(): void {
    this.inFlight.clear()
  }

  /**
   * Close the speaker's open turn now: one placeholder if audio arrived in it. Returns that placeholder's emit, or null
   * when none is due, so the caller yields only when there is something to wait for.
   */
  end(userId: string): Promise<void> | null {
    const turn = this.inFlight.get(userId)
    this.inFlight.delete(userId)
    return turn?.sawData ? this.emitIfDistinct(userId, turn.startSec, this.params.nowSec()) : null
  }

  /**
   * Close every open turn at the stop, and forget the runs. Returns the placeholders' emits, or null when no turn had
   * audio, so the caller yields only when there is something to wait for.
   */
  endAll(): Promise<void> | null {
    const stopSec = this.params.nowSec()
    if ([...this.inFlight.values()].some((turn) => turn.sawData)) return this.emitAll(stopSec)
    this.inFlight.clear()
    this.lastEmitSec.clear()
    return null
  }

  private async emitAll(stopSec: number): Promise<void> {
    for (const [userId, turn] of this.inFlight) {
      if (!turn.sawData) continue
      await this.emitIfDistinct(userId, turn.startSec, stopSec)
    }
    this.inFlight.clear()
    this.lastEmitSec.clear()
  }

  /**
   * Emit a `[redacted]` marker for `userId` only if there hasn't been one
   * for the same speaker within `REDACTION_COALESCE_SEC`. Discord's
   * speaker-end fires on every short pause, so without this gate one
   * continuous run of speech becomes a wall of `[redacted]: [redacted]`
   * lines in the transcript thread.
   *
   * When suppressed, we still update `lastEmitSec` to the new
   * `endSec` so the suppression window slides — i.e. as long as the user
   * keeps talking, no new markers; once they actually go silent for the
   * full window, the next burst gets its own marker.
   */
  private async emitIfDistinct(userId: string, startSec: number, endSec: number): Promise<void> {
    const lastEmitSec = this.lastEmitSec.get(userId)
    if (lastEmitSec !== undefined && startSec - lastEmitSec < REDACTION_COALESCE_SEC) {
      // Slide the window — the user is still in a continuous speech run.
      this.lastEmitSec.set(userId, endSec)
      return
    }
    this.lastEmitSec.set(userId, endSec)
    await this.params.emit({
      speakerId: userId,
      speakerName: '[redacted]',
      transcript: '[redacted]',
      isRedacted: true,
      startSec,
      endSec: Math.max(endSec, startSec + 0.1),
      words: [],
    })
  }
}
