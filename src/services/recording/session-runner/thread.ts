/** The recording's private thread: made or reused at start, announced, and where the finished recording is posted. */
import type { ConsentManager } from '@/services/consent/consent-manager/consent-manager.js'
import { createRecordingThread, postRecording, tempDirOf } from '@/services/discord/thread-poster.js'
import { readVoiceChannel } from '@/clients/discord/voice-channel.js'
import { reportParticipants, reportThread } from '@/services/recording/session-runner/reports.js'
import { DEFAULT_DISCORD_WEB_BASE, messageLink } from '@/config/discord-endpoints.js'
import type { PostProcessResult } from '@/services/recording/post-process.js'
import type { SessionRunnerParams } from '@/services/recording/session-runner/params.js'

export interface RecordingThreadParams {
  p: SessionRunnerParams
  /** Speakers who never consented, read when the recording is posted. */
  redactedSpeakerIds: () => Set<string>
}

export class RecordingThread {
  /** The private thread made or reused at start; null before then, or when making it failed. */
  private threadId: string | null = null
  /**
   * Message id of the session-start announcement — the first message in the thread. The end-of-session "Back to Top"
   * link anchors here so users can jump to the start of a multi-hour transcript in one click.
   */
  private firstMessageId: string | null = null

  constructor(private readonly params: RecordingThreadParams) {}

  get id(): string | null {
    return this.threadId
  }

  /**
   * Make or reuse the recording's private thread. Only the invoker and the current voice members are added, so the
   * recording and its transcripts are visible only to people who were in the call; captions stream into it, and at stop
   * the mp3 is attached to it. Best-effort: when creation fails the id stays null, the consent manager flushes any
   * queued prompts to the parent channel (the genuine no-thread fallback), and `deliver` refuses to post the mp3.
   */
  async open(consent: ConsentManager, memberIds: string[], threadNameTemplate: string | undefined): Promise<void> {
    const { p } = this.params
    const voiceChannelName = (await readVoiceChannel(p.client, p.voiceChannelId))?.name || p.voiceChannelId
    const threadMembers = Array.from(new Set([p.invokerUserId, ...memberIds].filter((id): id is string => !!id)))
    if (p.existingThreadId) {
      // Reuse. Creating unconditionally is what produced duplicate threads
      // with identical names on every stop/restart within a session.
      this.threadId = p.existingThreadId
      p.logger.info({ recordingId: p.recordingId, threadId: this.threadId }, 'reusing existing recording thread')
    } else {
      this.threadId = await createRecordingThread(
        p.rest,
        p.textChannelId,
        voiceChannelName,
        p.transcription,
        threadMembers,
        p.logger,
        // The operator's own template, when they set one. Absent keeps the
        // built-in `<voice> - <date> - <kind>`.
        threadNameTemplate,
      )
      // Report it home so core-server can hand it back on the next start (and
      // address the thread itself). No-op in self-host.
      if (this.threadId) void reportThread(p, this.threadId, p.textChannelId)
    }
    // Wire the thread id into the consent manager. This ALSO flushes any
    // prompts that the voice listeners queued during the join→now window:
    // into the thread when non-null, or to the parent channel when thread
    // creation failed (null) — the genuine no-thread fallback.
    consent.setThreadId(this.threadId)

    // Reconcile thread membership for the members we already know about.
    // Two different jobs depending on how we got the thread:
    //   - fresh thread → `createRecordingThread` already invited them, so
    //     just record that, or the manager re-adds every one of them.
    //   - REUSED thread → nothing invited anyone this start. Anyone who
    //     joined the call between the previous stop and now is in the room
    //     but not in the thread, so add them for real.
    if (p.existingThreadId) consent.addThreadMembers(threadMembers)
    else consent.markThreadMembers(threadMembers)

    // Same list, other half of the fix: everyone in the room at start goes on
    // core's participant roster. Late joiners are added as they arrive, via
    // VoiceCapture's onParticipant.
    reportParticipants(p, threadMembers)

    // Post the session-start announcement INSIDE the (private) thread — pings the invoker (if any) + every voice member
    // so they all get a Discord notification pointing at the thread, AND carries the 3-button consent row that is the
    // consent surface for everyone-in-voice-at-start. Posted unconditionally whenever a thread exists — NOT gated on
    // `invokerUserId` (issue #5: auto-started sessions have no invoker, so an invoker gate would leave non-speakers
    // unprompted and `firstMessageId` — the Back-to-Top anchor — unset). The returned message id anchors the
    // end-of-session Back-to-Top link.
    if (this.threadId) {
      this.firstMessageId = await consent.postSessionStart(
        p.invokerUserId ?? null,
        this.threadId,
        p.transcription,
        memberIds,
      )
    }
  }

  /**
   * Post the finished recording (the mp3 and VTT) into the recording thread, tell core it landed there, and close the
   * thread with a Back-to-Top link.
   */
  async deliver(result: PostProcessResult | null): Promise<void> {
    const { p } = this.params
    if (!result) return
    const { threadId, firstMessageId } = this
    // Reuse the thread created at session start so the mp3 lands in the
    // same place live captions streamed into. If start-time thread creation
    // failed (`threadId === null`), we DO NOT fall back to the parent
    // channel — posting a recording publicly is a privacy violation
    // regardless of surface. The audio is already written to the sink, so
    // nothing is lost; the operator gets a loud, actionable log.
    if (!threadId) {
      p.logger.error(
        {
          recordingId: p.recordingId,
          guildId: p.guildId,
          textChannelId: p.textChannelId,
        },
        'recording NOT posted to Discord: no private thread was created at session start. ' +
          'Two usual causes: the bot is missing the "Create Private Threads" permission, or ' +
          'textChannelId is not a standard text channel (a voice channel cannot parent a thread). ' +
          'The audio is safe — self-host writes it under OUTPUT_DIR, CFG-hosted keeps it in object storage.',
      )
      return
    }
    p.logger.info(
      { recordingId: p.recordingId, threadId, mp3Bytes: result.sizeBytes },
      '[deliver] posting recording to thread',
    )
    const posted = await postRecording(
      p.client,
      p.rest,
      threadId,
      p.recordingId,
      tempDirOf(result.mp3Path),
      result,
      result.captions,
      this.params.redactedSpeakerIds(),
      p.logger,
    )
    p.logger.info({ recordingId: p.recordingId, threadId, posted }, '[deliver] postRecording returned')

    // cs#352: tell core the MP3 actually landed in this thread, so its forum
    // sync stops posting a duplicate artifact link. ONLY on a full post —
    // the flag is monotonic core-side, so a partial/failed upload sends
    // nothing rather than false. parentChannelId is resent because core
    // writes `recordingThreadParentId: body.parentChannelId ?? null` —
    // omitting it would silently null the stored parent. Best-effort via
    // reportThread (warn-and-continue): a failed report never fails delivery.
    if (posted) {
      await reportThread(p, threadId, p.textChannelId, true)
    }

    // End-of-session "Back to Top" link. Anchors on the session-start
    // announcement (first message in the thread) so users can jump back
    // to the start of a multi-hour transcript in one click. Best-effort;
    // a missing first-message id (thread post failed) or a send error
    // just skips the link — the mp3 + VTT have already landed above.
    if (threadId && firstMessageId) {
      try {
        const url = messageLink(p.discordWebBase ?? DEFAULT_DISCORD_WEB_BASE, p.guildId, threadId, firstMessageId)
        await p.rest.postMessage(threadId, { content: `# [Back to Top](${url})` })
      } catch (err) {
        p.logger.warn({ err, recordingId: p.recordingId }, 'Back-to-Top link post failed (best-effort)')
      }
    }
  }
}
