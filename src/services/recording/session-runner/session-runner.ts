/**
 * SessionRunner — per-recording orchestrator for the standalone container.
 *
 * Owns one recording's full lifecycle: a {@link VoiceCapture} (Discord voice
 * connection), a {@link PcmCapture} (mp3-mix disk writer), a
 * {@link RecordingSession} (per-speaker Deepgram transcription), and a
 * {@link ConsentManager} (in-Discord button consent).
 *
 * Lifecycle:
 *   start()  → mkdir temp → join voice (capture ASAP) → create thread + wire consent surface
 *   pause()  → gate audio + transcription, close each speaker's open caption paragraph
 *   resume() → un-gate
 *   stop()   → leave voice → finalize PCM → mix → VTT → sink → post thread → report home
 *
 * The worker owns the end of the session: the empty channel, the scheduled end
 * and the end prompt are {@link SessionEnd}'s.
 *
 * Every stop, whoever asked for it, is reported home with its reason
 * ({@link StopReason}) so the platform's bookkeeping never outlives the
 * recording (cfg-core-server#366).
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VoiceCapture } from '@/services/voice/voice-capture.js'
import { PcmCapture } from '@/services/recording/pcm-capture.js'
import { RecordingSession, type TranscriptFinalEvent } from '@/services/recording/recording-session.js'
import { buildDeepgramTokenProvider } from '@/clients/deepgram/token-provider.js'
import type { ConsentManager } from '@/services/consent/consent-manager.js'
import type { ConsentStore } from '@/clients/consent-store.js'
import { processRecording, type PostProcessResult } from '@/services/recording/post-process.js'
import { ChunkRecorder, type ChunkInfo } from '@/services/recording/chunk-recorder.js'
import { postChunk } from '@/services/discord/thread-poster.js'
import { ConsentSync } from '@/services/consent/consent-sync.js'
import { CaptionAccumulator } from '@/services/recording/caption-accumulator.js'
import { SessionEnd, type EndPromptTrigger } from '@/services/recording/session-runner/session-end.js'
import type { SessionRunnerParams, SessionStatus, StopReason } from '@/services/recording/session-runner/params.js'
import { BillingClock } from '@/services/recording/session-runner/billing.js'
import { CaptionThread } from '@/services/recording/session-runner/caption-thread.js'
import { speakerName } from '@/services/recording/session-runner/speakers.js'
import { RecordingPresence } from '@/services/recording/session-runner/presence.js'
import { reportEnded, reportParticipants } from '@/services/recording/session-runner/reports.js'
import { deliverRecording } from '@/services/recording/session-runner/deliver.js'
import { openConsent, openThread, readChannelSettings, seedConsent, voiceMemberIds } from '@/services/recording/session-runner/start.js'
import type { Logger } from '@/clients/logger/logger.js'

export class SessionRunner {
  public readonly recordingId: string
  public readonly guildId: string
  public readonly voiceChannelId: string
  public readonly startedAt = Date.now()

  private status: SessionStatus = 'starting'
  private readonly logger: Logger
  private readonly params: SessionRunnerParams

  private tempDir = ''
  private consent!: ConsentManager
  private pcmCapture!: PcmCapture
  /** Real-time mp3 chunker (#131). Constructed in start(); a no-op when chunkMinutes<=0. */
  private chunkRecorder: ChunkRecorder | null = null
  private session!: RecordingSession
  private voice!: VoiceCapture
  /**
   * The session's transcript record. Bounded on two axes — no word-level
   * timings, hard entry cap — because it lives for the whole recording and
   * a 12hr session would otherwise grow it without limit (#6). See
   * {@link CaptionAccumulator}.
   */
  private readonly captions: CaptionAccumulator
  /** The empty channel, the scheduled end and the end prompt. */
  private readonly sessionEnd: SessionEnd
  /** CFG-hosted billing: the uptime and transcription ticks, and the stop when Crit-Coin runs out. */
  private readonly billing: BillingClock
  /** The live captions in the recording thread, and the bot's own messages there. */
  private readonly captionThread: CaptionThread

  /** The bot's recording indicator in the member list. */
  private readonly presence: RecordingPresence

  private threadId: string | null = null
  /**
   * Message id of the session-start announcement — the first message in
   * the thread. The end-of-session "Back to Top" link anchors here so
   * users can jump to the start of a multi-hour transcript in one click.
   */
  private firstThreadMessageId: string | null = null

  /** CFG-hosted consent bridge — only constructed when `cfg` is present. */
  private consentSync: ConsentSync | null = null
  /**
   * SELF-HOST ONLY channel-scoped consent memory. Null when CFG-hosted, where
   * core owns persistent consent — two writers would need reconciling, so
   * exactly one is ever constructed. Same split as {@link consentSync}.
   */
  private consentStore: ConsentStore | null = null
  /**
   * In-flight stop promise. The control-API `/stop` call kicks off the
   * full post-process (mix mp3, upload to object storage, post to Discord
   * thread) which takes seconds. When core-server's spawner then
   * SIGTERMs the container, the SIGTERM handler also calls stop() —
   * without this, the second call hits `status === 'stopping'` and
   * returns instantly, then SIGTERM proceeds to destroy the Discord
   * gateway WHILE deliver() is still running → the thread post fails
   * with "Expected token to be set." Re-entered stop() returns this
   * promise so SIGTERM actually waits for the post-process to finish.
   */
  private stopInFlight: Promise<void> | null = null
  /** Why this recording is stopping / stopped. First caller of stop() wins. */
  private stopReason: StopReason | null = null

  constructor(params: SessionRunnerParams) {
    this.params = params
    this.recordingId = params.recordingId
    this.guildId = params.guildId
    this.voiceChannelId = params.voiceChannelId
    this.logger = params.logger
    this.captions = new CaptionAccumulator({ logger: this.logger })
    this.sessionEnd = new SessionEnd({
      recordingId: params.recordingId,
      client: params.client,
      rest: params.rest,
      voiceChannelId: params.voiceChannelId,
      textChannelId: params.textChannelId,
      buttonKey: params.cfg?.installationId ?? params.recordingId,
      invokerUserId: params.invokerUserId,
      scheduledEndAt: params.scheduledEndAt,
      timings: params.timings,
      threadId: () => this.threadId,
      status: () => this.status,
      stop: (reason) => void this.stop(reason),
      logger: params.logger,
    })
    this.captionThread = new CaptionThread({
      recordingId: params.recordingId,
      rest: params.rest,
      textChannelId: params.textChannelId,
      threadId: () => this.threadId,
      logger: params.logger,
    })
    this.billing = new BillingClock({
      recordingId: params.recordingId,
      cfg: params.cfg,
      core: params.core,
      notify: (content) => this.captionThread.postBotMessage(content),
      stop: (reason) => void this.stop(reason),
      logger: params.logger,
    })
    this.presence = new RecordingPresence({ recordingId: params.recordingId, client: params.client, logger: params.logger })
  }

  /** Build the pipeline, join voice, and post the initial consent prompt. */
  async start(): Promise<void> {
    const p = this.params
    this.tempDir = await mkdtemp(join(tmpdir(), `disrecord-${this.recordingId}-`))

    const opened = openConsent(p)
    this.consent = opened.consent
    this.consentStore = opened.consentStore

    this.pcmCapture = new PcmCapture({
      recordingId: this.recordingId,
      tempDir: this.tempDir,
      consent: this.consent,
      logger: this.logger,
    })

    // Build the Deepgram token provider for this session. When transcription
    // is off for the session the mode collapses to 'disabled' ⇒ null
    // provider ⇒ record-only. Platform mode mints short-lived grant tokens
    // from core-server per per-speaker websocket; byok uses the static key.
    const effectiveMode = p.transcription ? p.deepgramMode : 'disabled'
    const tokenProvider = buildDeepgramTokenProvider({
      mode: effectiveMode,
      staticKey: p.deepgramKey ?? undefined,
      core: p.core,
      logger: this.logger,
    })

    const channelSettings = await readChannelSettings(p)

    await seedConsent(p, this.consent, this.consentStore)

    // The per-speaker webhook manager exists before the session can hear anyone: a caption from the
    // first words would otherwise go out as the bot (no name, no avatar). It posts nothing itself;
    // a speaker's webhook is made on their first caption. init() sweeps stale `cfg-resesh-rec-*`
    // webhooks a crashed session left, freeing slots under Discord's 15-per-channel cap.
    this.captionThread.openWebhooks()

    this.session = new RecordingSession({
      deepgramTokenProvider: tokenProvider,
      deepgramModel: p.deepgramModel,
      language: p.deepgramLanguage,
      consentedUserIds: this.consent.consentedIds(),
      // The settings store is the ONLY keyword source — the session policy
      // carries no operational config. Absent means
      // "nothing configured" and an explicit `[]` means "no boosts"; both
      // reach RecordingSession as no boosts, so no merge is left here.
      keywords: channelSettings.keywords,
      keyterms: channelSettings.keyterms,
      resolveSpeakerName: (userId) => speakerName(p.rest, p.guildId, userId),
      onTranscriptFinal: (event: TranscriptFinalEvent) => this.onTranscript(event),
      logger: this.logger,
    })
    // Keep the RecordingSession consent set in sync with the manager.
    this.consent.onConsent((userId) => void this.session.addConsentedUser(userId))
    this.consent.onDecline((userId) => this.session.addDeclinedUser(userId))

    // CFG-hosted: wire the consent-sync for LATE pushed updates from
    // core-server (Activity toggle, mid-session Discord button click).
    // Initial seed is handled inline above to give us access to the
    // policy's keyword fields too.
    if (p.cfg) {
      this.consentSync = new ConsentSync({ consent: this.consent, core: p.core, logger: this.logger })
    }

    this.voice = new VoiceCapture({
      client: p.client,
      guildId: p.guildId,
      voiceChannelId: p.voiceChannelId,
      session: this.session,
      pcmCapture: this.pcmCapture,
      consent: this.consent,
      // A human disconnecting the bot is an instruction to stop, not a fault
      // to recover from. End the recording the normal way so the mix, VTT and
      // thread post all still happen — stop() is re-entrant-safe, and
      // fire-and-forget keeps us off the gateway event loop.
      onExplicitDisconnect: (reason) => {
        this.logger.info({ recordingId: this.recordingId, reason }, 'ending recording — bot was removed from voice')
        void this.stop('bot-disconnected')
      },
      // Late joiner is in the room — put them on core's participant roster.
      // Unconditional, and separate from consent: the roster is what lets
      // them reach this session's recording afterwards.
      onParticipant: (userId) => reportParticipants(p, [userId]),
      // Who is left in the room, on every join/leave — the empty-channel clock.
      onOccupancyChanged: (humanIds) => this.sessionEnd.onOccupancy(humanIds),
      logger: this.logger,
    })

    // Look up voice members up front — used for thread invites, the
    // announcement ping list, and the member-seeding below. Cheap
    // (discord.js already holds them) and needs no live voice connection, so it runs
    // before the join.
    const memberIds = await voiceMemberIds(p.client, p.voiceChannelId)

    // ── Capture starts ASAP: voice.join() runs EARLY ────────────────────────
    // `join()` is the ONLY thing that establishes the VoiceConnection + audio
    // receiver, and @discordjs/voice has no pre-buffer. Delaying it behind the
    // ~4 awaited Discord REST round-trips of thread creation would permanently
    // drop the opening audio — including the auto-consented host/invoker's
    // session-start narration (they pass the consent gate immediately, so
    // their early audio WOULD be captured if a connection existed). So we join
    // first and reconcile the thread-creation race a different way:
    //
    //   1. Seed members-at-start as `seen`/`pending` so `noteSpeaker` (fired by
    //      the speaking/voiceStateUpdate listeners join() registers) is a no-op
    //      for them — no per-member prompt; their surface is the 3-button row
    //      on the announcement below. This is local (no Discord calls), so it
    //      runs BEFORE join() to fully pre-empt the double-prompt path.
    //   2. Tell the consent manager a thread IS coming (`expectThread`). Any
    //      consent prompt that fires in the join→setThreadId window is then
    //      QUEUED (not leaked to the parent channel) and flushed into the
    //      thread once `setThreadId` resolves below.
    await this.consent.promptInitial(memberIds)
    this.consent.expectThread()
    // If the join fails, no thread or announcement exists yet (we join BEFORE
    // creating them), so there's no orphaned thread + "click to consent"
    // surface for a recording that never starts. We DO still need to detach
    // the consent manager's interactionCreate listener — the runner is
    // never committed to the registry on a start() throw, so runStop() (which
    // calls consent.stop()) never runs. Mark failed + tear down, then rethrow
    // so recording-service releases the registry slot.
    try {
      await this.voice.join()
    } catch (err) {
      this.status = 'failed'
      this.consent.stop()
      await rm(this.tempDir, { recursive: true, force: true }).catch(() => {})
      this.logger.error(
        { err, recordingId: this.recordingId, guildId: this.guildId },
        'voice.join() failed — aborting start before any thread/announcement was created',
      )
      throw err
    }

    this.threadId = await openThread(p, this.consent, memberIds, channelSettings.threadNameTemplate)

    // Post the session-start announcement INSIDE the (private) thread —
    // pings the invoker (if any) + every voice member so they all get a
    // Discord notification pointing at the thread, AND carries the 3-button
    // consent row that is the consent surface for everyone-in-voice-at-start.
    // Posted unconditionally whenever a thread exists — NOT gated on
    // `invokerUserId` (issue #5: auto-started sessions have no invoker, so an
    // invoker gate would leave non-speakers unprompted and
    // `firstThreadMessageId` — the Back-to-Top anchor — unset).
    // The returned message id anchors the end-of-session Back-to-Top link.
    if (this.threadId) {
      this.firstThreadMessageId = await this.consent.postSessionStart(
        p.invokerUserId ?? null,
        this.threadId,
        p.transcription,
        memberIds,
      )
    }

    this.status = 'recording'

    // Who is here now, and when the table should end.
    await this.sessionEnd.arm()

    // The recording indicator under ReSesh in the member list.
    this.presence.set()

    // ── CFG-hosted: arm the pause-aware billing tick ────────────────────────
    // The separate `transcription` surcharge tick fires only when this
    // session runs on the platform Deepgram key (`effectiveMode ===
    // 'platform'`). BYOK or disabled transcription ⇒ server uptime only, no
    // surcharge. Intent comes from the session's own mode — not from any
    // rate env — and the platform-key-missing edge is covered by the
    // delivery gate: no key ⇒ no transcripts ⇒ `transcriptionDelivered`
    // stays false ⇒ no surcharge posted.
    this.billing.start(p.cfg != null && effectiveMode === 'platform')

    // Real-time mp3 chunking (#131) — additive + gated. A no-op unless
    // chunkMinutes>0; when armed it posts a windowed chunk into this thread on
    // the cadence + on pause/stop. Reads the same per-speaker PCM the mixer uses.
    this.chunkRecorder = new ChunkRecorder({
      recordingId: this.recordingId,
      chunkMinutes: p.chunkMinutes,
      tempDir: this.tempDir,
      getSpeakerFiles: () => this.pcmCapture.snapshotSpeakerFiles(),
      timelineByteNow: () => this.pcmCapture.timelineByteNow(),
      postChunk: (info) => this.postChunkToThread(info),
      logger: this.logger,
    })
    this.chunkRecorder.start()

    this.logger.info(
      { recordingId: this.recordingId, guildId: this.guildId, transcription: tokenProvider != null },
      'recording session started',
    )
  }

  /** Upload one live chunk into the recording thread (#131). No-op without a thread. */
  private async postChunkToThread(info: ChunkInfo): Promise<void> {
    if (!this.threadId) return
    await postChunk(this.params.client, this.threadId, this.recordingId, info, this.logger)
  }

  pause(): void {
    if (this.status !== 'recording') return
    this.status = 'paused'
    this.billing.pause()
    this.pcmCapture.setPaused(true)
    this.session.setPaused(true)
    // Flush the in-progress chunk so paused players can hear up to the break.
    void this.chunkRecorder?.onPause()
    this.captionThread.closeParagraphs()
    this.logger.info({ recordingId: this.recordingId }, 'recording paused')
  }

  resume(): void {
    if (this.status !== 'paused') return
    this.status = 'recording'
    this.billing.resume()
    this.pcmCapture.setPaused(false)
    this.session.setPaused(false)
    // Skip the paused span so the next chunk isn't buried under pause silence.
    this.chunkRecorder?.onResume()
    this.logger.info({ recordingId: this.recordingId }, 'recording resumed')
  }

  /**
   * Apply a consent update pushed over the control API.
   *
   * Drives the ConsentManager directly. Routing this solely through
   * `consentSync` would make the endpoint a silent no-op in self-host mode,
   * where that bridge is never constructed: the push would return 204, the
   * capture gate never open, and the session record zero bytes with no error (#7).
   * Both apply methods are idempotent, so the CFG-hosted bridge below can
   * safely re-apply the same update on its way to core-server bookkeeping.
   */
  pushConsent(userId: string, consented: boolean, remember = false): void {
    // Route through the SAME rule the Discord buttons use, rather than poking
    // the gate directly. Applying alone would make every API decision
    // this-session-only — declines included, which must always persist so
    // someone who said no is not asked again next week.
    //
    // Self-host: the persistent-decision listener above writes the store.
    // CFG-hosted: no listener is wired (core owns RecordingConsent), so this
    // emits to nobody and the push is a plain apply.
    this.consent.applyExternalDecision(userId, consented, remember)
    this.consentSync?.applyPushedUpdate(userId, consented)
  }

  /**
   * Stop the session: leave voice, finalize PCM, mix mp3, generate VTT,
   * store via the sink, and post the result into Discord. Runs to
   * completion — callers that need a fast HTTP response should not await it.
   */
  async stop(reason: StopReason = 'control-stop'): Promise<void> {
    if (this.status === 'stopped') return
    if (this.stopInFlight) return this.stopInFlight
    // The first caller's reason is THE reason — a platform stop that lands
    // while a channel-empty stop is already running does not rewrite history.
    this.stopReason ??= reason
    this.stopInFlight = this.runStop()
    try {
      await this.stopInFlight
    } finally {
      this.stopInFlight = null
    }
  }

  private async runStop(): Promise<void> {
    if (this.status === 'stopped' || this.status === 'stopping') return
    this.status = 'stopping'
    const rid = this.recordingId
    const reason: StopReason = this.stopReason ?? 'control-stop'
    // Numbered checkpoint logs so a hung / failed stop is easy to triage
    // from production logs without having to instrument later. Every
    // step that does external I/O (Discord, ffmpeg, object storage)
    // gets its own log line so the breakpoint is visible.
    this.logger.info({ recordingId: rid, reason }, '[runStop] 0/9 stopping')

    // Lifecycle first: no timer may fire a second stop mid-pipeline, and the
    // end prompt (if one is up) says what happened while the gateway is
    // still connected to say it.
    await this.sessionEnd.end(reason).catch((err) =>
      this.logger.warn({ err, recordingId: rid }, 'end prompt resolution failed (best-effort)'),
    )

    this.consent.stop()
    this.presence.clear()
    this.voice.leave('session-stop')
    this.logger.info({ recordingId: rid }, '[runStop] 1/9 voice left + presence cleared')

    await this.pcmCapture.onSessionStop()
    this.logger.info({ recordingId: rid }, '[runStop] 2/9 pcm capture stopped')

    // Flush the trailing chunk (#131) now that the final PCM is on disk, before
    // temp cleanup — best-effort, never blocks the whole-session mp3.
    await this.chunkRecorder?.finalize().catch((err) =>
      this.logger.warn({ err, recordingId: rid }, 'final chunk flush failed'),
    )

    await this.session.stop()
    this.logger.info(
      {
        recordingId: rid,
        captions: this.captions.size,
        captionsDropped: this.captions.droppedCount,
      },
      '[runStop] 3/9 recording session stopped',
    )

    // CFG-hosted: stop the billing timer + post the final partial-minute
    // tick. Best-effort — a failed tick must not block post-processing.
    await this.billing.stop().catch((err) =>
      this.logger.warn({ err, recordingId: rid }, 'final billing tick failed'),
    )
    this.logger.info({ recordingId: rid }, '[runStop] 4/9 billing timer stopped')

    // The finished recording's length, reported home with the end (#74).
    // Stays undefined when nothing was mixed or post-processing threw.
    let durationMs: number | undefined
    try {
      const result = await processRecording(
        rid,
        this.pcmCapture.getResult(),
        this.params.sink,
        {
          guildId: this.guildId,
          voiceChannelId: this.voiceChannelId,
          durationMs: Date.now() - this.startedAt,
          speakerCount: this.pcmCapture.speakerCount,
          transcription: this.params.transcription,
        },
        this.logger,
        {
          captions: this.captions.size > 0 ? this.captions.snapshot() : undefined,
          redactedSpeakerIds: this.redactedSpeakerIds(),
        },
      )
      this.logger.info(
        {
          recordingId: rid,
          producedOutput: !!result,
          mp3SizeBytes: result?.sizeBytes ?? null,
          durationMs: result?.durationMs ?? null,
        },
        '[runStop] 5/9 processRecording returned',
      )
      durationMs = result?.durationMs
      if (result) {
        await this.deliver(result)
        this.logger.info({ recordingId: rid }, '[runStop] 6/9 delivery complete')
      } else {
        this.logger.warn({ recordingId: rid }, 'nothing recorded — no output produced')
      }
    } catch (err) {
      this.status = 'failed'
      this.logger.error({ err, recordingId: rid }, '[runStop] post-processing or delivery FAILED')
    } finally {
      await rm(this.tempDir, { recursive: true, force: true }).catch(() => {})
      this.logger.info({ recordingId: rid }, '[runStop] 7/9 temp dir cleaned')

      // Drain any still-queued per-speaker ops so a late edit can't fire
      // against a deleted webhook. Best-effort — anything still pending
      // after the session is going down anyway.
      const drained = await this.captionThread.drain()
      this.logger.info(
        { recordingId: rid, drained },
        '[runStop] 8/9 speaker op queue drained',
      )

      // Delete the per-speaker webhooks the manager created so we don't
      // leave residue in the channel's webhook list (15-cap globally).
      await this.captionThread.closeWebhooks()
      if (this.status !== 'failed') this.status = 'stopped'
      this.logger.info(
        { recordingId: rid, status: this.status, reason },
        '[runStop] 9/9 recording session stopped',
      )

      // Close the loop with the platform — the report that was missing when
      // a kicked bot ended cleanly and core kept the session "active" for
      // days. Time-bounded + best-effort inside the client; never throws.
      await reportEnded(this.params, reason, durationMs)
      try {
        this.params.onStopped?.(reason)
      } catch (err) {
        this.logger.warn({ err, recordingId: rid }, 'onStopped callback threw')
      }
    }
  }

  /**
   * Post the end prompt. The platform relays "the Discord event ended" through the control API
   * (`POST /v1/recordings/:id/prompt-end`); a prompt already on screen makes this a no-op.
   */
  promptEnd(trigger: EndPromptTrigger): Promise<void> {
    return this.sessionEnd.promptEnd(trigger)
  }

  /** The parent channel's webhooks, sorted by owner, for the control API's audit. Null without MANAGE_WEBHOOKS. */
  async auditWebhooks() {
    return this.captionThread.auditWebhooks()
  }

  /** Delete another recording's stale caption webhooks in the parent channel, for the control API's sweep. */
  async sweepWebhooks() {
    return this.captionThread.sweepWebhooks()
  }

  /** Snapshot for the control API. */
  describe(): {
    recordingId: string
    guildId: string
    voiceChannelId: string
    status: SessionStatus
    startedAt: number
    speakerCount: number
    /** Who has decided what, so an operator can act on a visible id. */
    consent: { consented: string[]; pending: string[]; declined: string[] }
    paused: boolean
    /** Recording lifecycle — for the dashboard / ops, not for control. */
    scheduledEndAt: string | null
    discordEventId: string | null
    humansPresent: number | null
    endPromptPosted: boolean
    stopReason: StopReason | null
  } {
    return {
      recordingId: this.recordingId,
      guildId: this.guildId,
      voiceChannelId: this.voiceChannelId,
      status: this.status,
      startedAt: this.startedAt,
      speakerCount: this.pcmCapture?.speakerCount ?? 0,
      // Who has decided what — so an operator can act on a NAME they can see
      // instead of hand-typing a snowflake.
      consent: {
        consented: [...this.consent.consentedIds()],
        pending: [...this.consent.pendingIds()],
        declined: [...this.consent.declinedIds()],
      },
      paused: this.status === 'paused',
      scheduledEndAt: this.params.scheduledEndAt?.toISOString() ?? null,
      discordEventId: this.params.discordEventId ?? null,
      ...this.sessionEnd.state,
      stopReason: this.stopReason,
    }
  }

  /** Post the finished recording into the thread; see {@link deliverRecording}. */
  private deliver(result: PostProcessResult | null): Promise<void> {
    return deliverRecording(this.params, result, {
      threadId: this.threadId,
      firstThreadMessageId: this.firstThreadMessageId,
      redactedSpeakerIds: () => this.redactedSpeakerIds(),
    })
  }

  private onTranscript(event: TranscriptFinalEvent): void {
    // First delivered transcript flips the gate that lets the transcription
    // surcharge bill. Set BEFORE pushing the caption so a tick that fires
    // concurrently with the first event still sees the flag.
    this.billing.noteTranscript()
    // `event.words` is deliberately NOT retained — the accumulator's whole
    // job is to keep the session-lifetime record small, and the word array is
    // consumed below (phone-home) rather than at stop. See CaptionAccumulator.
    this.captions.add({
      speakerName: event.speakerName,
      speakerId: event.speakerId,
      transcript: event.transcript,
      startSec: event.startSec,
      endSec: event.endSec,
    })

    // Stream the finalized utterance into the live thread (best-effort). Only
    // finals reach the thread: a line appears once it is said, never as
    // in-progress text. Redacted utterances are skipped — surfacing a
    // non-consenting speaker's words would defeat the redaction. The VTT
    // posted at stop still includes the complete record.
    if (this.threadId && !event.isRedacted) {
      this.captionThread.postFinal(event)
    }

    // CFG-hosted: phone the finalized utterance home so core-server can
    // persist it + fan out the live-caption SSE. No-op self-host (the
    // core client is a no-op when `cfg` is absent), best-effort otherwise.
    if (this.params.cfg) {
      void this.params.core.postTranscript({
        speakerId: event.speakerId,
        speakerName: event.speakerName,
        transcript: event.transcript,
        isRedacted: event.isRedacted,
        startSec: event.startSec,
        endSec: event.endSec,
        words: event.words.length > 0 ? event.words : undefined,
      })
    }
  }

  private redactedSpeakerIds(): Set<string> {
    return this.captions.redactedSpeakerIds(this.consent.consentedIds())
  }
}
