/** The stop's mix: the finished recording, mixed and stored before the thread posts it. */
import { processRecording, type PostProcessResult } from '@/services/recording/post-process.js'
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
