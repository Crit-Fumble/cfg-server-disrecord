/** How each speaker's live Deepgram stream is opened and segmented. */

/** Deepgram expects PCM at this sample rate (matches Discord Opus output). */
export const OPUS_SAMPLE_RATE = 48_000

/**
 * Deepgram segmentation tuning — see each field below. WS connections stay open
 * across utterances (cfg-core-server#63), so a finalize closes a segment, not
 * the stream.
 */
export interface DeepgramStreamTuning {
  utteranceEndMs: number
  endpointing: number
  vadEvents: boolean
}

export const DEEPGRAM_STREAM_TUNING: DeepgramStreamTuning = {
  /**
   * Wall-clock silence (ms) before we force a Deepgram `Finalize`, AND the
   * value sent as `utterance_end_ms`.
   *
   * This is the DOMINANT segment-length control, not `endpointing` below.
   * Discord only sends frames while someone is speaking, so when a speaker
   * stops there is no trailing silence in the stream at all — Deepgram cannot
   * endpoint on something it never receives, and the timer in onSpeakerEnd is
   * what actually closes the segment.
   *
   * 3000 (owner request, 2026-07-22: trade latency for accuracy until
   * transcription moves in-house). At 1500 a speaker who pauses ~2s between
   * sentences gets a forced finalize at EVERY sentence break, which causes two
   * problems at once:
   *
   *   - short segments starve the model of context, so context-resolvable
   *     phrases degrade ("Encourage" heard as "In College") — see #10
   *   - one message per final, so a slow monologue posts dozens of thread
   *     messages per minute — see #11
   *
   * 3000ms merges sentences separated by a normal speaking pause into one
   * segment. Cost: a final lands up to 1.5s later than at 1500: accuracy,
   * not latency, is what this trades for.
   */
  utteranceEndMs: 3000,
  /**
   * Trailing-silence threshold (ms) before Deepgram emits the final
   * transcript for a speech segment. Only bites for pauses WITHIN a speaking
   * burst (Discord's speaking hangover keeps frames flowing briefly); the
   * end-of-utterance case is handled by the forced Finalize above.
   *
   * 500ms clips the last 1–2 words off sentences that trail off softly; 2000
   * (set alongside utteranceEndMs) keeps mid-sentence thinking pauses from
   * splitting a thought in half. Must stay UNDER utteranceEndMs so the
   * UtteranceEnd message still fires after the final.
   */
  endpointing: 2000,
  /** Deepgram per-frame speech-detection telemetry; not consumed yet. */
  vadEvents: true,
}
