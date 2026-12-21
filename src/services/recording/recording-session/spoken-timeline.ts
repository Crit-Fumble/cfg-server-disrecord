import type { DeepgramWord } from '@/types/deepgram.js'

/** A frame this much later than the audio before it runs out starts a new burst. Less is network jitter. */
const PAUSE_MS = 100

/** Audio sent without a pause: its first moment on the stream's clock and on the wall clock. */
interface Burst {
  streamSec: number
  wallMs: number
}

/**
 * When the audio on one Deepgram socket was spoken. Deepgram times words by the audio it was sent, and silence is never
 * sent, so its clock stops at each pause. This keeps where each burst of speech began on both clocks, to turn a word's
 * times back into wall-clock ones.
 */
export class SpokenTimeline {
  private readonly bursts: Burst[] = []
  private sentSec = 0

  /** Audio went on the wire, in order. `arrivedAtMs` is when it was heard, which is earlier when it waited for the socket. */
  sent(seconds: number, arrivedAtMs: number): void {
    const last = this.bursts.at(-1)
    if (!last || arrivedAtMs - wallMsIn(last, this.sentSec) > PAUSE_MS) {
      this.bursts.push({ streamSec: this.sentSec, wallMs: arrivedAtMs })
    }
    this.sentSec += seconds
  }

  /** When a line's first word began and its last one ended, or null when nothing sent can say. */
  spanOf(words: readonly DeepgramWord[]): { startMs: number; endMs: number } | null {
    const last = this.bursts.at(-1)
    if (!last) return null
    if (words.length === 0) {
      const endMs = wallMsIn(last, this.sentSec)
      return { startMs: endMs, endMs }
    }
    return { startMs: this.place(words[0]).startMs, endMs: this.place(words[words.length - 1]).endMs }
  }

  /**
   * A word belongs to the burst its middle is in, and is cut to that burst: Deepgram's edges are loose, and one that
   * spills over a pause would otherwise land on the far side of it.
   */
  private place(word: DeepgramWord): { startMs: number; endMs: number } {
    const middle = (word.start + word.end) / 2
    let at = this.bursts.length - 1
    while (at > 0 && this.bursts[at].streamSec > middle) at -= 1
    const burst = this.bursts[at]
    const burstEndSec = this.bursts[at + 1]?.streamSec ?? this.sentSec
    return {
      startMs: wallMsIn(burst, Math.max(word.start, burst.streamSec)),
      endMs: wallMsIn(burst, Math.min(word.end, burstEndSec)),
    }
  }
}

function wallMsIn(burst: Burst, streamSec: number): number {
  return burst.wallMs + (streamSec - burst.streamSec) * 1000
}
