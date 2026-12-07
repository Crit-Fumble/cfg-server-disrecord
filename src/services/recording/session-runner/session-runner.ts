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
import { ActivityType } from 'discord.js'
import { VoiceCapture } from '@/services/voice/voice-capture.js'
import { PcmCapture } from '@/services/recording/pcm-capture.js'
import { RecordingSession, type TranscriptFinalEvent } from '@/services/recording/recording-session.js'
import { buildDeepgramTokenProvider } from '@/clients/deepgram/token-provider.js'
import { ConsentManager } from '@/services/consent/consent-manager.js'
import { FileConsentStore, type ConsentStore } from '@/clients/consent-store.js'
import type { ChannelSettings } from '@/services/settings/settings-store.js'
import { processRecording } from '@/services/recording/post-process.js'
import { ChunkRecorder, type ChunkInfo } from '@/services/recording/chunk-recorder.js'
import { createRecordingThread, postChunk, postRecording, tempDirOf } from '@/services/discord/thread-poster.js'
import { DEFAULT_DISCORD_WEB_BASE, messageLink } from '@/config/discord-endpoints.js'
import { readVoiceChannel } from '@/clients/discord/voice-channel.js'
import { ConsentSync } from '@/services/consent/consent-sync.js'
import { CaptionAccumulator } from '@/services/recording/caption-accumulator.js'
import { SessionEnd, type EndPromptTrigger } from '@/services/recording/session-runner/session-end.js'
import type { SessionRunnerParams, SessionStatus, StopReason } from '@/services/recording/session-runner/params.js'
import { BillingClock } from '@/services/recording/session-runner/billing.js'
import { CaptionThread } from '@/services/recording/session-runner/caption-thread.js'
import { speakerName } from '@/services/recording/session-runner/speakers.js'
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

  private threadId: string | null = null
  /**
   * Tracks whether we've set the bot's presence to the recording-indicator
   * activity in this session, so {@link runStop} only clears it once.
   * Presence is a global (bot-identity-wide) state, not per-guild — see
   * the comments on {@link setRecordingPresence} for the multi-tenant
   * caveat.
   */
  private presenceSet = false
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
  }

  /** Build the pipeline, join voice, and post the initial consent prompt. */
  async start(): Promise<void> {
    const p = this.params
    this.tempDir = await mkdtemp(join(tmpdir(), `disrecord-${this.recordingId}-`))

    this.consent = new ConsentManager({
      recordingId: this.recordingId,
      // CFG-hosted ⇒ installationId (Prisma RecordingSession.id, the FK
      // core-server's handleConsentButton upserts against). Self-host ⇒
      // local recordingId — there is no core-server, the container's
      // own gateway handler picks the click up.
      buttonKey: p.cfg?.installationId ?? this.recordingId,
      client: p.client,
      rest: p.rest,
      textChannelId: p.textChannelId,
      // Split-channel sessions mirror consent prompts into the voice
      // channel's chat with a link to the thread (dr#4).
      voiceChannelId: p.voiceChannelId,
      // threadId is wired below via setThreadId once createRecordingThread
      // resolves — consent prompts then target the thread (with the user
      // added on demand) and fall back to textChannelId on any failure.
      initialConsented: p.invokerUserId ? [p.invokerUserId] : [],
      logger: this.logger,
    })

    // Self-host: remember channel-scoped decisions across sessions, which is
    // what the "Yes, and remember" button has always claimed to do. The
    // manager decides WHAT is worth remembering (core's rule, mirrored); this
    // only writes it down. Never wired CFG-hosted — core's handleConsentButton
    // is the writer there.
    if (!p.cfg) {
      const store = new FileConsentStore({ path: p.consentStorePath, logger: this.logger })
      this.consentStore = store
      this.consent.onPersistentDecision((userId, status) => {
        void store.set(p.guildId, p.voiceChannelId, userId, status)
      })
    }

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
    // ── The container's OWN settings for this channel ──────────────────────
    // Scene over world defaults, field by field. This is the ONLY source of
    // Deepgram keywords/keyterms — the session policy
    // carries the consent set and nothing operational. Without boosts the
    // model misses player names ("Keyway" instead of "Keawe"), monster names,
    // jargon, etc.; hosted installations get the file written by core (the
    // `/data/disrecord` bind), self-hosters edit it via dashboard/control API.
    let channelSettings: ChannelSettings = {}
    try {
      channelSettings = await p.settingsStore.effective(p.guildId, p.voiceChannelId)
    } catch (err) {
      // Never fail a recording over configuration — fall back to whatever the
      // platform (or env) supplies, which is exactly the pre-settings behaviour.
      this.logger.warn({ err }, 'settings lookup failed — falling back to session policy / env defaults')
    }
    // Once per start, before the voice join, so a start that fails there still
    // says what it read. Counts only: keywords and keyterms hold player names.
    const { keywords, keyterms, threadNameTemplate } = channelSettings
    this.logger.info(
      { guildId: p.guildId, keywords: keywords?.length ?? 0, keyterms: keyterms?.length ?? 0, threadNameTemplate: Boolean(threadNameTemplate) },
      'channel settings resolved',
    )

    // ── CFG-hosted: pre-fetch the session policy ────────────────────────────
    // The seeded consent list only — auto-consent for the invoker plus anyone
    // who pre-consented via the Activity / channel settings.
    if (p.cfg) {
      const policy = await p.core.fetchSessionPolicy()
      for (const userId of policy.consentedUserIds) {
        this.consent.applyConsent(userId)
      }
      this.logger.info({ consented: policy.consentedUserIds.length }, 'consent seeded from session policy')
    } else if (this.consentStore) {
      // ── Self-host: the local store IS the session policy ──────────────────
      // Same job as the CFG-hosted branch above — apply the decisions people
      // have already made for this channel so they aren't re-prompted every
      // session. Without it "Yes, and remember" remembered nothing, because
      // core's webhook (the only writer) does not exist here.
      try {
        const stored = await this.consentStore.load(p.guildId, p.voiceChannelId)
        for (const [userId, status] of stored) {
          if (status === 'opted-in') this.consent.applyConsent(userId)
          else this.consent.applyDecline(userId)
        }
        this.logger.info({ stored: stored.size }, 'consent seeded from local store')
      } catch (err) {
        // Never fail a recording over remembered preferences — everyone just
        // gets prompted, which is the pre-store behaviour.
        this.logger.warn({ err }, 'local consent seed failed — every speaker will be prompted')
      }
    }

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
      onParticipant: (userId) => this.reportParticipants([userId]),
      // Who is left in the room, on every join/leave — the empty-channel clock.
      onOccupancyChanged: (humanIds) => this.sessionEnd.onOccupancy(humanIds),
      logger: this.logger,
    })

    // Look up voice members up front — used for thread invites, the
    // announcement ping list, and the member-seeding below. Cheap
    // (discord.js already holds them) and needs no live voice connection, so it runs
    // before the join.
    const memberIds = await this.voiceMemberIds()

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

    // Create the live thread NOW (private — only the invoker + current
    // voice members get added, so the recording artifact + transcripts
    // are visible only to people who were in the call). When
    // transcription is on, captions stream into it; on stop the mp3 is
    // attached to this same thread instead of creating a new one.
    // Best-effort — `createRecordingThread` returns null on failure; the
    // consent manager then flushes any queued prompts to the parent channel
    // (genuine no-thread fallback) and `deliver` refuses to post the mp3.
    const voiceChannelName = await this.voiceChannelName()
    const threadMembers = Array.from(new Set([p.invokerUserId, ...memberIds].filter((id): id is string => !!id)))
    if (p.existingThreadId) {
      // Reuse. Creating unconditionally is what produced duplicate threads
      // with identical names on every stop/restart within a session.
      this.threadId = p.existingThreadId
      this.logger.info(
        { recordingId: this.recordingId, threadId: this.threadId },
        'reusing existing recording thread',
      )
    } else {
      this.threadId = await createRecordingThread(
        p.rest,
        p.textChannelId,
        voiceChannelName,
        p.transcription,
        threadMembers,
        this.logger,
        // The operator's own template, when they set one. Absent keeps the
        // built-in `<voice> - <date> - <kind>`.
        channelSettings.threadNameTemplate,
      )
      // Report it home so core-server can hand it back on the next start (and
      // address the thread itself). No-op in self-host.
      if (this.threadId) void this.reportThread(this.threadId, p.textChannelId)
    }
    // Wire the thread id into the consent manager. This ALSO flushes any
    // prompts that the voice listeners queued during the join→now window:
    // into the thread when non-null, or to the parent channel when thread
    // creation failed (null) — the genuine no-thread fallback.
    this.consent.setThreadId(this.threadId)

    // Reconcile thread membership for the members we already know about.
    // Two different jobs depending on how we got the thread:
    //   - fresh thread → `createRecordingThread` already invited them, so
    //     just record that, or the manager re-adds every one of them.
    //   - REUSED thread → nothing invited anyone this start. Anyone who
    //     joined the call between the previous stop and now is in the room
    //     but not in the thread, so add them for real.
    if (p.existingThreadId) this.consent.addThreadMembers(threadMembers)
    else this.consent.markThreadMembers(threadMembers)

    // Same list, other half of the fix: everyone in the room at start goes on
    // core's participant roster. Late joiners are added as they arrive, via
    // VoiceCapture's onParticipant.
    this.reportParticipants(threadMembers)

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

    // Surface a recording indicator on the bot's presence/activity so
    // members see "🔴 Recording session" under ReSesh in the member list.
    // Best-effort — presence updates aren't gated by Discord permissions
    // (it's a bot self-update), but any failure is logged and the
    // session continues either way.
    this.setRecordingPresence()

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
   * Apply a consent update pushed by core-server (CFG-hosted only). No-op
   * when this session has no consent-sync wired (self-host).
   */
  /**
   * Tell core-server which thread this recording is using. Fire-and-forget:
   * the core client is a no-op in self-host, and a failure only costs thread
   * reuse on the NEXT start, never this recording.
   */
  /**
   * Put a set of Discord users on core's participant roster for this
   * session. No-op in self-host (no core to tell). Fire-and-forget: the
   * client swallows its own failures, so this never delays voice handling
   * or the start path.
   */
  private reportParticipants(discordUserIds: string[]): void {
    if (!this.params.cfg) return
    void this.params.core.postParticipants(discordUserIds)
  }

  private async reportThread(
    threadId: string,
    parentChannelId: string | null,
    attachmentUploaded?: boolean,
  ): Promise<void> {
    if (!this.params.cfg) return
    await this.params.core.postRecordingThread(threadId, parentChannelId, attachmentUploaded).catch((err: unknown) => {
      this.logger.warn({ err, recordingId: this.recordingId, threadId }, 'thread report failed')
    })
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
    this.clearRecordingPresence()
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
      await this.reportEnded(reason, durationMs)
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

  private async reportEnded(reason: StopReason, durationMs: number | undefined): Promise<void> {
    if (!this.params.cfg) return
    await this.params.core.postRecordingEnded(reason, durationMs).catch((err: unknown) => {
      this.logger.warn({ err, recordingId: this.recordingId, reason }, 'recording-ended report failed')
    })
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

  private async deliver(result: Awaited<ReturnType<typeof processRecording>>): Promise<void> {
    if (!result) return
    const p = this.params
    // Reuse the thread created at session start so the mp3 lands in the
    // same place live captions streamed into. If start-time thread creation
    // failed (`threadId === null`), we DO NOT fall back to the parent
    // channel — posting a recording publicly is a privacy violation
    // regardless of surface. The audio is already written to the sink, so
    // nothing is lost; the operator gets a loud, actionable log.
    if (!this.threadId) {
      this.logger.error(
        {
          recordingId: this.recordingId,
          guildId: this.guildId,
          textChannelId: p.textChannelId,
        },
        'recording NOT posted to Discord: no private thread was created at session start. ' +
          'Two usual causes: the bot is missing the "Create Private Threads" permission, or ' +
          'textChannelId is not a standard text channel (a voice channel cannot parent a thread). ' +
          'The audio is safe — self-host writes it under OUTPUT_DIR, CFG-hosted keeps it in object storage.',
      )
      return
    }
    this.logger.info(
      { recordingId: this.recordingId, threadId: this.threadId, mp3Bytes: result.sizeBytes },
      '[deliver] posting recording to thread',
    )
    const posted = await postRecording(
      p.client,
      p.rest,
      this.threadId,
      this.recordingId,
      tempDirOf(result.mp3Path),
      result,
      result.captions,
      this.redactedSpeakerIds(),
      this.logger,
    )
    this.logger.info(
      { recordingId: this.recordingId, threadId: this.threadId, posted },
      '[deliver] postRecording returned',
    )

    // cs#352: tell core the MP3 actually landed in this thread, so its forum
    // sync stops posting a duplicate artifact link. ONLY on a full post —
    // the flag is monotonic core-side, so a partial/failed upload sends
    // nothing rather than false. parentChannelId is resent because core
    // writes `recordingThreadParentId: body.parentChannelId ?? null` —
    // omitting it would silently null the stored parent. Best-effort via
    // reportThread (warn-and-continue): a failed report never fails delivery.
    if (posted) {
      await this.reportThread(this.threadId, p.textChannelId, true)
    }

    // End-of-session "Back to Top" link. Anchors on the session-start
    // announcement (first message in the thread) so users can jump back
    // to the start of a multi-hour transcript in one click. Best-effort;
    // a missing first-message id (thread post failed) or a send error
    // just skips the link — the mp3 + VTT have already landed above.
    if (this.threadId && this.firstThreadMessageId) {
      try {
        const url = messageLink(p.discordWebBase ?? DEFAULT_DISCORD_WEB_BASE, p.guildId, this.threadId, this.firstThreadMessageId)
        await p.rest.postMessage(this.threadId, { content: `# [Back to Top](${url})` })
      } catch (err) {
        this.logger.warn({ err, recordingId: this.recordingId }, 'Back-to-Top link post failed (best-effort)')
      }
    }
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

  /**
   * Set the bot's presence to a recording-indicator activity so members
   * see "🔴 Recording session" under ReSesh in the member list. Presence
   * updates are a bot self-update — no Discord permissions are required
   * (no CHANGE_NICKNAME, MANAGE_GUILD, etc.).
   *
   * Multi-tenant caveat: presence is keyed on the bot identity, not the
   * guild. If two disrecord containers run concurrently for the same
   * ReSesh bot token (separate users / separate guilds), the most recent
   * presence update wins globally. For solo / single-tenant deployments
   * this is fine; at scale we'd need a central coordinator to manage a
   * shared "any session active?" presence. Acceptable for now.
   */
  private setRecordingPresence(): void {
    try {
      const user = this.params.client.user
      if (!user) return
      user.setPresence({
        activities: [{ name: '🔴 Recording session', type: ActivityType.Watching }],
        status: 'online',
      })
      this.presenceSet = true
    } catch (err) {
      this.logger.warn(
        { err, recordingId: this.recordingId },
        'failed to set recording presence (best-effort)',
      )
    }
  }

  /**
   * Clear the recording-indicator presence set by {@link setRecordingPresence}.
   * No-op when presence was never set (e.g. start() failed before reaching
   * the presence call).
   */
  private clearRecordingPresence(): void {
    if (!this.presenceSet) return
    this.presenceSet = false
    try {
      const user = this.params.client.user
      if (!user) return
      user.setPresence({ activities: [], status: 'online' })
    } catch (err) {
      this.logger.warn(
        { err, recordingId: this.recordingId },
        'failed to clear recording presence (best-effort)',
      )
    }
  }

  private async voiceMemberIds(): Promise<string[]> {
    const { client } = this.params
    const channel = await readVoiceChannel(client, this.voiceChannelId)
    return channel ? Array.from(channel.members.keys()).filter((id) => id !== client.user?.id) : []
  }

  private async voiceChannelName(): Promise<string> {
    return (await readVoiceChannel(this.params.client, this.voiceChannelId))?.name || this.voiceChannelId
  }
}
