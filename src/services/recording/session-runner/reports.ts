/**
 * What the worker tells core-server about a recording. Each is a no-op in self-host, where there is no core to tell, and
 * best-effort otherwise: a failed report is logged and never fails the recording.
 */
import type { SessionRunnerParams, StopReason } from '@/services/recording/session-runner/params.js'

type ReportParams = Pick<SessionRunnerParams, 'recordingId' | 'cfg' | 'core' | 'logger'>

/**
 * Put a set of Discord users on core's participant roster for this session. Fire-and-forget: the client swallows its
 * own failures, so this never delays voice handling or the start path.
 */
export function reportParticipants(p: ReportParams, discordUserIds: string[]): void {
  if (!p.cfg) return
  void p.core.postParticipants(discordUserIds)
}

/** Tell core-server which thread this recording is using. A failure only costs thread reuse on the NEXT start. */
export async function reportThread(
  p: ReportParams,
  threadId: string,
  parentChannelId: string | null,
  attachmentUploaded?: boolean,
): Promise<void> {
  if (!p.cfg) return
  await p.core.postRecordingThread(threadId, parentChannelId, attachmentUploaded).catch((err: unknown) => {
    p.logger.warn({ err, recordingId: p.recordingId, threadId }, 'thread report failed')
  })
}

/** Tell core-server the recording ended, and why. */
export async function reportEnded(p: ReportParams, reason: StopReason, durationMs: number | undefined): Promise<void> {
  if (!p.cfg) return
  await p.core.postRecordingEnded(reason, durationMs).catch((err: unknown) => {
    p.logger.warn({ err, recordingId: p.recordingId, reason }, 'recording-ended report failed')
  })
}
