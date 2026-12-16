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
   * Wall-clock silence (ms) before we force a Deepgram `Finalize`, AND the value sent as `utterance_end_ms`.
   *
   * This is the DOMINANT segment-length control, not `endpointing` below. Discord only sends frames while someone is
   * speaking, so when a speaker stops there is no trailing silence in the stream at all: Deepgram cannot endpoint on
   * something it never receives, and the timer in FinalizeTimers is what closes the segment.
   *
   * It is also nearly all of a caption's delay: Deepgram answers a Finalize in about 300 ms. A shorter wait shows lines
   * sooner, but cuts a slow speaker's sentence at each pause, and a short segment gives the model less context to tell
   * words that sound alike apart ("sees" heard as "seize"). Deepgram takes no less than 1000.
   */
  utteranceEndMs: 1500,
  /**
   * Trailing-silence threshold (ms) before Deepgram emits the final transcript for a speech segment. Only bites for
   * pauses WITHIN a speaking burst (Discord's speaking hangover keeps frames flowing briefly, and an open mic never
   * stops them); the end-of-utterance case is handled by the forced Finalize above.
   *
   * 500 clips the last words off sentences that trail off softly. Must stay UNDER utteranceEndMs so the UtteranceEnd
   * message still fires after the final.
   */
  endpointing: 1000,
  /** Deepgram per-frame speech-detection telemetry; not consumed yet. */
  vadEvents: true,
}
