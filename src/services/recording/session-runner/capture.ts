import { rm } from 'node:fs/promises'
import { VoiceCapture, type VoiceCaptureParams } from '@/services/voice/voice-capture/voice-capture.js'
import { PcmCapture } from '@/services/recording/pcm-capture.js'
import { RecordingSession, type SentAudio } from '@/services/recording/recording-session/recording-session.js'
import type { TranscriptFinalEvent } from '@/types/captions.js'
import { ChunkRecorder } from '@/services/recording/chunk-recorder.js'
import { postChunk } from '@/services/discord/thread-poster.js'
import { speakerName } from '@/services/recording/session-runner/speakers.js'
import { buildDeepgramTokenProvider } from '@/clients/deepgram/token-provider.js'
import type { DeepgramTokenProvider } from '@/clients/deepgram/deepgram.js'
import type { ConsentManager } from '@/services/consent/consent-manager/consent-manager.js'
import type { ChannelSettings } from '@/types/settings.js'
import type { SessionRunnerParams } from '@/services/recording/session-runner/params.js'

/** What the voice connection tells the runner. */
export type VoiceHandlers = Pick<VoiceCaptureParams, 'onExplicitDisconnect' | 'onParticipant' | 'onOccupancyChanged'>

export interface CaptureParams {
  p: SessionRunnerParams
  /** This recording's own temp dir, made first at start. */
  tempDir: string
  consent: ConsentManager
  /** The recording thread, once there is one: where the live chunks go. */
  threadId: () => string | null
}

/**
 * One recording's capture pipeline: its temp dir, the per-speaker PCM writer the mix reads, the per-speaker
 * transcription, the voice connection that feeds both, and the live mp3 chunker (#131).
 *
 * It is built in the start's order. The PCM writer comes first, before consent is seeded, because it pre-opens the
 * stream of each speaker who consents; transcription comes after the seed, from the consent set as seeded.
 */
export class Capture {
  readonly pcm: PcmCapture
  /** Whether this session transcribes on the platform Deepgram key, the one mode core bills. */
  readonly onPlatformKey: boolean
  private readonly tokenProvider: DeepgramTokenProvider | null
  private session!: RecordingSession
  private voice!: VoiceCapture
  /** Real-time mp3 chunker (#131). Constructed in startChunks(); a no-op when chunkMinutes<=0. */
  private chunkRecorder: ChunkRecorder | null = null

  constructor(private readonly params: CaptureParams) {
    const { p, tempDir, consent } = params
    this.pcm = new PcmCapture({ recordingId: p.recordingId, tempDir, consent, logger: p.logger })

    // Build the Deepgram token provider for this session. When transcription is off for the session the mode collapses
    // to 'disabled' ⇒ null provider ⇒ record-only. Platform mode mints short-lived grant tokens from core-server per
    // per-speaker websocket; byok uses the static key.
    const effectiveMode = p.transcription ? p.deepgramMode : 'disabled'
    this.onPlatformKey = effectiveMode === 'platform'
    this.tokenProvider = buildDeepgramTokenProvider({
      mode: effectiveMode,
      staticKey: p.deepgramKey ?? undefined,
      core: p.core,
      logger: p.logger,
    })
  }

  /** Whether anything transcribes this session: false is record-only. */
  get transcribing(): boolean {
    return this.tokenProvider != null
  }

  /** Build the transcription and the voice connection that feeds it, once consent is seeded. Joins nothing yet. */
  listen(
    settings: ChannelSettings,
    onTranscript: (event: TranscriptFinalEvent) => void,
    handlers: VoiceHandlers,
  ): void {
    const { p, consent } = this.params
    this.session = new RecordingSession({
      deepgramTokenProvider: this.tokenProvider,
      deepgramModel: p.deepgramModel,
      language: p.deepgramLanguage,
      consentedUserIds: consent.consentedIds(),
      // The settings store is the ONLY keyword source — the session policy carries no operational config. Absent means
      // "nothing configured" and an explicit `[]` means "no boosts"; both reach RecordingSession as no boosts, so no
      // merge is left here.
      keywords: settings.keywords,
      keyterms: settings.keyterms,
      timelineStartMs: () => this.pcm.timelineStartMs(),
      resolveSpeakerName: (userId) => speakerName(p.rest, p.guildId, userId),
      onTranscriptFinal: onTranscript,
      logger: p.logger,
    })
    // Keep the RecordingSession consent set in sync with the manager.
    consent.onConsent((userId) => void this.session.addConsentedUser(userId))
    consent.onDecline((userId) => this.session.addDeclinedUser(userId))

    this.voice = new VoiceCapture({
      client: p.client,
      guildId: p.guildId,
      voiceChannelId: p.voiceChannelId,
      session: this.session,
      pcmCapture: this.pcm,
      consent,
      ...handlers,
      logger: p.logger,
    })
  }

  /** Join the voice channel: from here the capture hears the room. */
  join(): Promise<void> {
    return this.voice.join()
  }

  /**
   * Real-time mp3 chunking (#131) — additive + gated. A no-op unless chunkMinutes>0; when armed it posts a windowed
   * chunk into the thread on the cadence + on pause/stop. Reads the same per-speaker PCM the mixer uses.
   */
  startChunks(): void {
    const { p } = this.params
    this.chunkRecorder = new ChunkRecorder({
      recordingId: p.recordingId,
      chunkMinutes: p.chunkMinutes,
      tempDir: this.params.tempDir,
      getSpeakerFiles: () => this.pcm.snapshotSpeakerFiles(),
      timelineByteNow: () => this.pcm.timelineByteNow(),
      // Upload one live chunk into the recording thread. No-op without a thread.
      postChunk: async (info) => {
        const threadId = this.params.threadId()
        if (!threadId) return
        await postChunk(p.client, threadId, p.recordingId, info, p.logger)
      },
      logger: p.logger,
    })
    this.chunkRecorder.start()
  }

  pause(): void {
    this.pcm.setPaused(true)
    this.session.setPaused(true)
    // Flush the in-progress chunk so paused players can hear up to the break.
    void this.chunkRecorder?.onPause()
  }

  resume(): void {
    this.pcm.setPaused(false)
    this.session.setPaused(false)
    // Skip the paused span so the next chunk isn't buried under pause silence.
    this.chunkRecorder?.onResume()
  }

  leave(): void {
    this.voice.leave('session-stop')
  }

  /** Close every speaker's PCM stream, so the files the mix reads are complete. */
  stopPcm(): Promise<void> {
    return this.pcm.onSessionStop()
  }

  /**
   * Flush the trailing chunk (#131) once the final PCM is on disk, before temp cleanup — best-effort, never blocks the
   * whole-session mp3.
   */
  async finalizeChunks(): Promise<void> {
    await this.chunkRecorder?.finalize().catch((err) =>
      this.params.p.logger.warn({ err, recordingId: this.params.p.recordingId }, 'final chunk flush failed'),
    )
  }

  /** What was sent to Deepgram since the last call; the counts outlive {@link stopTranscription}. */
  takeSentAudio(): SentAudio {
    return this.session.takeSentAudio()
  }

  stopTranscription(): Promise<void> {
    return this.session.stop()
  }

  removeTempDir(): Promise<void> {
    return rm(this.params.tempDir, { recursive: true, force: true }).catch(() => {})
  }
}
