import type { RecordingService, StartRecordingRequest } from '@/services/recording/recording-service.js'
import { GuildConflictError, SessionNotFoundError } from '@/services/recording/session-registry.js'
import { ChannelOutsideGuildError, type SessionChannelKind } from '@/services/discord/session-channels.js'
import { VoiceJoinError } from '@/services/voice/voice-capture/voice-capture.js'

/** What the recording use cases act on. */
export interface RecordingsDeps {
  service: RecordingService
}

export type StartOutcome =
  | { kind: 'started'; recordingId: string }
  | { kind: 'guild-conflict'; conflictingRecordingId: string }
  | { kind: 'channel-outside-guild'; channel: SessionChannelKind; message: string }
  | { kind: 'voice-join-failed' }

/** A call on one running recording: it ran, or there is no such recording. */
export type SessionOutcome = { kind: 'done' } | { kind: 'not-found' }

/** Start a recording in a guild that has none. A failure nobody planned for throws. */
export async function startRecording(deps: RecordingsDeps, req: StartRecordingRequest): Promise<StartOutcome> {
  try {
    return { kind: 'started', recordingId: await deps.service.start(req) }
  } catch (err) {
    if (err instanceof GuildConflictError) {
      return { kind: 'guild-conflict', conflictingRecordingId: err.conflictingRecordingId }
    }
    if (err instanceof ChannelOutsideGuildError) {
      return { kind: 'channel-outside-guild', channel: err.channel, message: err.message }
    }
    if (err instanceof VoiceJoinError) return { kind: 'voice-join-failed' }
    throw err
  }
}

async function onSession(call: () => unknown): Promise<SessionOutcome> {
  try {
    await call()
    return { kind: 'done' }
  } catch (err) {
    if (err instanceof SessionNotFoundError) return { kind: 'not-found' }
    throw err
  }
}

export function pauseRecording(deps: RecordingsDeps, recordingId: string): Promise<SessionOutcome> {
  return onSession(() => deps.service.pause(recordingId))
}

export function resumeRecording(deps: RecordingsDeps, recordingId: string): Promise<SessionOutcome> {
  return onSession(() => deps.service.resume(recordingId))
}

/**
 * Stop a recording, and resolve only once its delivery is done: mix, upload, Discord post and cleanup. core-server
 * kills the container after this answers, so answering early would kill it mid-delivery. core-server's own fetch
 * timeout bounds the wait.
 */
export function stopRecording(deps: RecordingsDeps, recordingId: string): Promise<SessionOutcome> {
  return onSession(() => deps.service.stop(recordingId))
}

/**
 * The platform's relay for "the Discord event ended": post the one-button end prompt into the thread. The worker
 * decides what happens next (a click ends it; unanswered, it ends only if the channel is empty), and a prompt already
 * on screen makes this a no-op.
 */
export function promptEnd(deps: RecordingsDeps, recordingId: string): Promise<SessionOutcome> {
  return onSession(() => deps.service.promptEnd(recordingId, 'event-ended'))
}

/**
 * CFG-hosted consent push: core-server has saved the member's RecordingConsent row, and the live consent gate honors
 * the change at once. Applying the same decision twice changes nothing.
 */
export function pushConsent(
  deps: RecordingsDeps,
  recordingId: string,
  consent: { discordUserId: string; consented: boolean; remember: boolean },
): Promise<SessionOutcome> {
  return onSession(() => deps.service.pushConsent(recordingId, consent.discordUserId, consent.consented, consent.remember))
}

/** One recording's snapshot, or null when it is not running. */
export function describeRecording(deps: RecordingsDeps, recordingId: string) {
  return deps.service.describe(recordingId)
}

export function listRecordings(deps: RecordingsDeps) {
  return deps.service.list()
}

/**
 * Every cfg-resesh-* webhook in the recording's destination channel, sorted into mine, recording-stale,
 * resesh-other-feature and foreign, for ops to see what is eating the channel's 15-webhook cap before a sweep. Null
 * when there is no such recording or the bot lacks Manage Webhooks.
 */
export function auditWebhooks(deps: RecordingsDeps, recordingId: string) {
  return deps.service.auditWebhooks(recordingId)
}

/**
 * Delete the stale cfg-resesh-rec-* webhooks (another recording's) in the recording's destination channel, and leave
 * other ReSesh features' webhooks and foreign integrations alone. Null when there is no such recording. Cleanup across
 * channels is an admin task outside the API.
 */
export function sweepWebhooks(deps: RecordingsDeps, recordingId: string) {
  return deps.service.sweepWebhooks(recordingId)
}
