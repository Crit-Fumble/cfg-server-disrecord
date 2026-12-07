/** The finished recording: mixed and stored at stop, then posted into the recording thread. */
import { postRecording, tempDirOf } from '@/services/discord/thread-poster.js'
import { processRecording, type PostProcessResult } from '@/services/recording/post-process.js'
import { reportThread } from '@/services/recording/session-runner/reports.js'
import { DEFAULT_DISCORD_WEB_BASE, messageLink } from '@/config/discord-endpoints.js'
import type { PcmCapture } from '@/services/recording/pcm-capture.js'
import type { CaptionAccumulator } from '@/services/recording/caption-accumulator.js'
import type { SessionRunnerParams } from '@/services/recording/session-runner/params.js'

/** What the stop hands the mix. */
export interface MixInput {
  startedAt: number
  pcmCapture: PcmCapture
  /** The session's transcript record, written out as the VTT. */
  captions: CaptionAccumulator
  /** Speakers who never consented, read when the mix runs. */
  redactedSpeakerIds: () => Set<string>
}

/** Mix the recording, trim it, write its VTT and store both through the sink. Null when nothing was recorded. */
export function mixRecording(p: SessionRunnerParams, input: MixInput): Promise<PostProcessResult | null> {
  const { pcmCapture, captions } = input
  return processRecording(
    p.recordingId,
    pcmCapture.getResult(),
    p.sink,
    {
      guildId: p.guildId,
      voiceChannelId: p.voiceChannelId,
      durationMs: Date.now() - input.startedAt,
      speakerCount: pcmCapture.speakerCount,
      transcription: p.transcription,
    },
    p.logger,
    {
      captions: captions.size > 0 ? captions.snapshot() : undefined,
      redactedSpeakerIds: input.redactedSpeakerIds(),
    },
  )
}

/** Where the runner's recording goes: what start() set up for it. */
export interface DeliverAt {
  /** The private thread made or reused at start; null when that failed. */
  threadId: string | null
  /** The session-start announcement, which the Back-to-Top link anchors on. */
  firstThreadMessageId: string | null
  /** Speakers who never consented, read when the recording is posted. */
  redactedSpeakerIds: () => Set<string>
}

/**
 * Post the finished recording (the mp3 and VTT) into the recording thread, tell core it landed there, and close the
 * thread with a Back-to-Top link.
 */
export async function deliverRecording(
  p: SessionRunnerParams,
  result: PostProcessResult | null,
  at: DeliverAt,
): Promise<void> {
  if (!result) return
  const { threadId, firstThreadMessageId } = at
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
    at.redactedSpeakerIds(),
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
  if (threadId && firstThreadMessageId) {
    try {
      const url = messageLink(p.discordWebBase ?? DEFAULT_DISCORD_WEB_BASE, p.guildId, threadId, firstThreadMessageId)
      await p.rest.postMessage(threadId, { content: `# [Back to Top](${url})` })
    } catch (err) {
      p.logger.warn({ err, recordingId: p.recordingId }, 'Back-to-Top link post failed (best-effort)')
    }
  }
}
