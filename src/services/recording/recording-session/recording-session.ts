/**
 * RecordingSession — per-session orchestrator that fans out per-speaker PCM
 * audio to Deepgram and emits finalized transcripts via callback.
 *
 * No CFG-internal coupling: no MessageBatcher (caller handles output), no SSE
 * publish (caller hooks via callback), no perf-burst instrumentation. Streams
 * stay open across silence (cfg-core-server#63), only torn down on `stop()` or
 * mid-session decline.
 *
 * The session-level concerns (Discord voice connection, opus → PCM decode,
 * speaker subscribe/unsubscribe) live in services/voice/voice-capture/voice-capture.ts and call this
 * class's onSpeakerStart/onSpeakerData/onSpeakerEnd methods.
 */

import { createDeepgramStream, type DeepgramStreamingClient, type DeepgramTokenProvider } from '@/clients/deepgram/deepgram.js'
import { keytermsOf } from '@/clients/deepgram/url.js'
import type { TranscriptFinalEvent } from '@/types/captions.js'
import type { DeepgramStreamOptions } from '@/types/deepgram.js'
import type { Logger } from '@/clients/logger/logger.js'
import { DEEPGRAM_STREAM_TUNING, OPUS_SAMPLE_RATE } from '@/config/deepgram-stream.js'
import { Redactions } from '@/services/recording/recording-session/redactions.js'
import { FinalizeTimers } from '@/services/recording/recording-session/finalize-timers.js'

export interface RecordingSessionParams {
  /**
   * Deepgram token provider — resolves the websocket credential per speaker
   * (platform mints a grant token, byok returns the static key). Null
   * disables transcription entirely (record-only).
   */
  deepgramTokenProvider: DeepgramTokenProvider | null
  /** Defaults to 'nova-3'. */
  deepgramModel?: string
  /** Defaults to 'en'. */
  language?: string
  keywords?: string[]
  keyterms?: string[]
  /** Resolve a Discord user ID to a display name. Cached per-session. */
  resolveSpeakerName: (userId: string) => Promise<string>
  /** Called once per finalized transcript (consented + redacted placeholders). */
  onTranscriptFinal: (event: TranscriptFinalEvent) => void | Promise<void>
  /**
   * Consent set. When provided, speakers NOT in the set are redacted — a
   * single `[redacted]` placeholder is emitted per turn instead of opening
   * a Deepgram stream. When null/undefined, no redaction (all speakers
   * transcribed verbatim).
   */
  consentedUserIds?: Set<string>
  logger?: Logger
}

/** What this recording sent to Deepgram since the last report: the units Deepgram bills. */
export interface SentAudio {
  /** Seconds of audio sent, by speaker. Silence is never sent, so it is never here. */
  speakers: Array<{ speakerId: string; seconds: number }>
  /** Whether the streams asked for keyterms, which Deepgram charges for on top. */
  keyterms: boolean
}

export class RecordingSession {
  /**
   * Pause flag. Public for legacy tests; callers should prefer `setPaused()`
   * so they get the side-effect cleanup (flush in-flight bursts, close
   * Deepgram streams). `onSpeakerData` short-circuits on `paused` regardless
   * of how it was set.
   */
  public paused = false

  private readonly deepgramTokenProvider: DeepgramTokenProvider | null
  private readonly deepgramModel: string
  private readonly language: string
  private readonly keywords: string[]
  private readonly keyterms: string[]
  private readonly resolveSpeakerName: (userId: string) => Promise<string>
  private readonly onTranscriptFinal: (event: TranscriptFinalEvent) => void | Promise<void>
  private readonly consentedUserIds: Set<string> | null
  private readonly logger: Logger | null

  private readonly speakerStreams = new Map<string, DeepgramStreamingClient>()
  private readonly speakerNames = new Map<string, string>()
  /** Seconds sent since the last {@link takeSentAudio}. Apart from the streams, which leave their map as they close. */
  private readonly sentSeconds = new Map<string, number>()

  /** Non-consenters' turns: one `[redacted]` placeholder per run of speech. */
  private readonly redactions = new Redactions({ emit: (event) => this.emit(event), nowSec: () => this.nowSec() })
  /** Each speaker's Finalize after a silence, or when another speaker takes the floor. */
  private readonly finalizeTimers: FinalizeTimers

  private sessionStartedAtMs: number | null = null

  constructor(params: RecordingSessionParams) {
    this.deepgramTokenProvider = params.deepgramTokenProvider
    this.deepgramModel = params.deepgramModel ?? 'nova-3'
    this.language = params.language ?? 'en'
    this.keywords = params.keywords ?? []
    this.keyterms = params.keyterms ?? []
    this.resolveSpeakerName = params.resolveSpeakerName
    this.onTranscriptFinal = params.onTranscriptFinal
    this.consentedUserIds = params.consentedUserIds ?? null
    this.logger = params.logger ?? null
    this.finalizeTimers = new FinalizeTimers({ stream: (userId) => this.speakerStreams.get(userId), logger: this.logger })
  }

  /** Wall-clock anchor for all caption startSec values, lazily set. */
  private getSessionStartedAtMs(): number {
    if (this.sessionStartedAtMs === null) {
      this.sessionStartedAtMs = Date.now()
    }
    return this.sessionStartedAtMs
  }

  /** Seconds since the session's wall-clock anchor. */
  private nowSec(): number {
    return (Date.now() - this.getSessionStartedAtMs()) / 1000
  }

  /**
   * Toggle pause. When paused:
   *   - `onSpeakerData` short-circuits (no audio to Deepgram, no audio
   *     would land in a future mp3 mix)
   *   - any in-flight redaction trackers are cleared so a paused-during
   *     burst doesn't emit a delayed `[redacted]` marker on resume
   *   - live Deepgram streams are left open (avoids 1-3s reconnect cost
   *     on resume — they just receive no frames while paused)
   */
  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    if (paused) {
      // Discard any partial redacted turns — we can't honestly mark them
      // and the next post-pause burst will start a fresh tracker anyway.
      this.redactions.dropAll()
    }
  }

  async onSpeakerStart(userId: string): Promise<void> {
    // Pause gate: ignore all speaker activity while paused — no transcripts,
    // no audio, no `[redacted]` markers from the pause window.
    if (this.paused) return

    // Turn-taking finalize bookkeeping (see FinalizeTimers): the speaker's own pending finalize is cancelled, and
    // everyone else's fires now.
    this.finalizeTimers.takeFloor(userId)

    // Redaction gate: non-consenters never get a Deepgram stream. Track them
    // so onSpeakerEnd can emit a [redacted] placeholder (vs silently dropping).
    if (this.consentedUserIds != null && !this.consentedUserIds.has(userId)) {
      this.redactions.begin(userId)
      return
    }

    // No token provider → transcription is disabled for this session.
    // Treat consenters as a no-op (audio still captured upstream for the
    // mixdown / recording-only path; we just don't transcribe).
    if (!this.deepgramTokenProvider) return

    const existing = this.speakerStreams.get(userId)
    if (existing && !existing.closed) return

    const options: DeepgramStreamOptions = {
      model: this.deepgramModel,
      language: this.language,
      encoding: 'linear16',
      sampleRate: OPUS_SAMPLE_RATE,
      channels: 1,
      smartFormat: true,
      utteranceEndMs: DEEPGRAM_STREAM_TUNING.utteranceEndMs,
      endpointing: DEEPGRAM_STREAM_TUNING.endpointing,
      vadEvents: DEEPGRAM_STREAM_TUNING.vadEvents,
      keywords: this.keywords.length > 0 ? this.keywords : undefined,
      keyterms: this.keyterms.length > 0 ? this.keyterms : undefined,
    }
    const deepgramStream = createDeepgramStream(this.deepgramTokenProvider, options, (seconds) => {
      this.sentSeconds.set(userId, (this.sentSeconds.get(userId) ?? 0) + seconds)
    })

    this.speakerStreams.set(userId, deepgramStream)
    this.getSessionStartedAtMs()

    if (!this.speakerNames.has(userId)) {
      this.speakerNames.set(userId, await this.resolveSpeakerName(userId))
    }
    const speakerName = this.speakerNames.get(userId)!

    deepgramStream.on('transcript', (ev) => {
      const text = ev.transcript.trim()
      if (!text) return

      // Only a final is a caption. Deepgram sends in-progress results too,
      // since UtteranceEnd needs them (clients/deepgram/deepgram.ts), and they are dropped.
      if (!ev.isFinal) return

      // Anchor each final to WALL CLOCK at arrival — NOT Deepgram's per-stream
      // word offsets. Those offsets count only audio STREAMED on the socket,
      // which is silence-suppressed: we hold the WS open with keepalives and
      // send only speech frames, so the Deepgram clock drifts ever further
      // behind real time as silence accumulates. The mixed mp3, by contrast, is
      // silence-PADDED to wall clock — so using the Deepgram clock for global
      // placement piles captions into the early audio and starves the tail
      // (a long session's captions stop well short of its end, and the final
      // mp3 parts get no VTT). The final lands shortly after
      // the speech, so `now` ≈ utterance end; subtract the utterance's own
      // length for its start. Matches the wall-clock basis the redacted path
      // (onSpeakerStart / onSpeakerEnd) already uses.
      const nowSec = this.nowSec()
      const utteranceDurationSec =
        ev.words.length > 0 ? Math.max(0, ev.words[ev.words.length - 1].end - ev.words[0].start) : 0
      const globalStartSec = Math.max(0, nowSec - utteranceDurationSec)

      void this.emit({
        speakerId: userId,
        speakerName,
        transcript: ev.transcript,
        isRedacted: false,
        startSec: globalStartSec,
        endSec: Math.max(nowSec, globalStartSec + 0.1),
        words: ev.words,
      })
    })

    deepgramStream.on('error', (err) => {
      this.logger?.error({ err, userId }, 'deepgram stream error')
    })

    deepgramStream.on('close', (code, reason) => {
      this.logger?.info({ userId, code, reason }, 'deepgram WS closed — next utterance will reopen')
      this.speakerStreams.delete(userId)
    })

    try {
      await deepgramStream.connect()
    } catch (err) {
      this.logger?.error({ err, userId }, 'failed to connect to deepgram')
      this.speakerStreams.delete(userId)
    }
  }

  onSpeakerData(userId: string, pcmMono: Buffer): void {
    if (this.paused) return

    const stream = this.speakerStreams.get(userId)
    if (stream && !stream.closed) {
      stream.send(pcmMono)
      return
    }

    // Frame for an unconsented speaker — note that real audio arrived so
    // onSpeakerEnd emits the placeholder.
    this.redactions.noteData(userId)

    // Consent flipped mid-burst race: addConsentedUser called but the
    // next onSpeakerStart hasn't fired yet. Open the stream now; current
    // frame is dropped during handshake but subsequent frames land OK.
    if (this.consentedUserIds != null && this.consentedUserIds.has(userId)) {
      this.redactions.drop(userId)
      void this.onSpeakerStart(userId)
    }
  }

  async onSpeakerEnd(userId: string): Promise<void> {
    if (this.paused) return
    const placeholder = this.redactions.end(userId)
    if (placeholder) await placeholder

    // Keep the Deepgram WS open across silence — the keepalive frame holds
    // it open on Deepgram's side, and closing-then-reopening on a per-utterance
    // basis costs 1-3s of reconnect handshake on the next utterance
    // (cfg-core-server#63). A Finalize after the silence window closes the
    // utterance instead (FinalizeTimers).
    this.finalizeTimers.schedule(userId)
  }

  /**
   * Promote a late-consenting user to an open Deepgram stream. If they had an
   * in-flight unconsented turn, emit the redacted placeholder first.
   *
   * Order matters: flip `consentedUserIds` SYNCHRONOUSLY before any await.
   * Live session bug — the user reliably starts speaking again the moment
   * they click Allow, and onSpeakerStart (called by voice-capture) checks
   * `consentedUserIds.has(userId)` to decide whether to gate as redacted
   * or open a Deepgram stream. If the consent flip happens AFTER an await
   * (e.g. after the placeholder's emit), that next burst gets a second
   * [redacted] cue and never transcribes. Flipping first closes the race.
   */
  async addConsentedUser(userId: string): Promise<void> {
    if (this.consentedUserIds == null) return
    this.consentedUserIds.add(userId)

    const placeholder = this.redactions.end(userId)
    if (placeholder) await placeholder
    const existing = this.speakerStreams.get(userId)
    if (existing && !existing.closed) return
    await this.onSpeakerStart(userId)
  }

  /** Mid-session opt-out. Closes the user's live stream and gates future turns. */
  addDeclinedUser(userId: string): void {
    if (this.consentedUserIds == null) return
    this.consentedUserIds.delete(userId)
    this.redactions.drop(userId)
    const stream = this.speakerStreams.get(userId)
    if (stream && !stream.closed) {
      void stream.close().catch((err) => {
        this.logger?.warn({ err, userId }, 'failed to close stream on mid-session decline')
      })
    }
    this.speakerStreams.delete(userId)
  }

  /** The audio sent since the last call, which starts the count again. */
  takeSentAudio(): SentAudio {
    const speakers = [...this.sentSeconds].map(([speakerId, seconds]) => ({ speakerId, seconds }))
    this.sentSeconds.clear()
    const asked = keytermsOf({ model: this.deepgramModel, keywords: this.keywords, keyterms: this.keyterms })
    return { speakers, keyterms: asked.length > 0 }
  }

  /** Tear down all streams and flush any in-flight redacted turns. */
  async stop(): Promise<void> {
    const placeholders = this.redactions.endAll()
    if (placeholders) await placeholders

    // Clear any pending speech-end finalize timers — we're closing the
    // streams below anyway, and the Drain step below fires Finalize on
    // every still-open stream as part of stop().
    this.finalizeTimers.clearAll()

    // ── Drain: ask Deepgram to flush pending finals BEFORE closing ──────────
    // Deepgram only emits a final transcript for an in-progress utterance
    // when `utterance_end_ms` of silence elapses OR a CloseStream / Finalize
    // is received. If the user clicks Stop right after speech, the in-flight
    // utterance hasn't hit its silence threshold and CloseStream's
    // flush-then-close race can drop the final before our `transcript`
    // handler sees it — the VTT then comes out missing that last utterance
    // even though the user heard themselves speak it. Sending Finalize
    // first, then giving the WS a short grace window before close, gives
    // Deepgram time to deliver pending finals on the same connection.
    for (const s of this.speakerStreams.values()) {
      if (!s.closed) s.finalize()
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 800))

    const closes = Array.from(this.speakerStreams.values()).map((s) => s.close())
    await Promise.allSettled(closes)
    this.speakerStreams.clear()
  }

  private async emit(event: TranscriptFinalEvent): Promise<void> {
    try {
      await this.onTranscriptFinal(event)
    } catch (err) {
      this.logger?.error({ err, speakerId: event.speakerId }, 'onTranscriptFinal threw')
    }
  }
}
