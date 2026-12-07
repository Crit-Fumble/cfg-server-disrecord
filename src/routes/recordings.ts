/**
 * The recording routes of the control API.
 *
 *   POST /v1/recordings            { guildId, voiceChannelId, textChannelId?, transcription?, threadId?,
 *                                     scheduledEndAt?, discordEventId? } → { recordingId }
 *                                  → 409 guild_conflict when the guild already has a recording
 *                                  → 422 channel_outside_guild when the text channel or thread is another guild's
 *                                  → 502 voice_join_failed when the bot cannot join the voice channel
 *   POST /v1/recordings/:id/pause  → 204
 *   POST /v1/recordings/:id/resume → 204
 *   POST /v1/recordings/:id/stop   → 200   (blocks until delivery complete)
 *   POST /v1/recordings/:id/prompt-end → 204  (post the "Session over? [End recording]" prompt)
 *   POST /v1/recordings/:id/consent { discordUserId, consented } → 204  (CFG-hosted consent push)
 *   GET  /v1/recordings/:id        → { status, startedAt, speakerCount, paused }
 *   GET  /v1/recordings            → [ ... ]
 *   GET  /v1/recordings/:id/webhooks       → categorized cfg-resesh-* + foreign webhook list
 *   POST /v1/recordings/:id/webhooks/sweep → delete stale cfg-resesh-rec-* webhooks
 */

import type { FastifyInstance, FastifyReply } from 'fastify'
import {
  auditWebhooks,
  describeRecording,
  listRecordings,
  pauseRecording,
  promptEnd,
  pushConsent,
  resumeRecording,
  startRecording,
  stopRecording,
  sweepWebhooks,
  type RecordingsDeps,
  type SessionOutcome,
  type StartOutcome,
} from '@/controllers/recordings/recordings.js'
import type { Logger } from '@/clients/logger/logger.js'

interface StartBody {
  guildId?: string
  voiceChannelId?: string
  textChannelId?: string
  transcription?: boolean
  invokerUserId?: string
  /** Reuse this thread instead of creating one — see StartRecordingRequest. */
  threadId?: string
  /** ISO scheduled end of the session — see StartRecordingRequest. */
  scheduledEndAt?: string
  /** The Discord scheduled event this recording belongs to — see StartRecordingRequest. */
  discordEventId?: string
}

interface ConsentBody {
  discordUserId?: string
  consented?: boolean
  /**
   * Persist the decision beyond this session (self-host only — CFG-hosted has
   * no listener, core owns RecordingConsent). Mirrors the buttons: a DECLINE
   * always persists regardless of this flag; a consent persists only when it
   * is set, matching "Yes, and remember" vs "Yes, this time only".
   */
  remember?: boolean
}

/**
 * Answer a call on one recording: `status` when it ran, 404 when there is no such recording, and 500, logged, when it
 * failed in a way nobody planned for.
 */
async function answer(
  reply: FastifyReply,
  status: number,
  logger: Logger,
  call: () => Promise<SessionOutcome>,
): Promise<FastifyReply> {
  let outcome: SessionOutcome
  try {
    outcome = await call()
  } catch (err) {
    logger.error({ err }, 'control: request failed')
    return reply.status(500).send({ error: err instanceof Error ? err.message : 'request failed' })
  }
  if (outcome.kind === 'not-found') return reply.status(404).send({ error: 'not_found' })
  return reply.status(status).send()
}

export function registerRecordingRoutes(app: FastifyInstance, deps: RecordingsDeps, logger: Logger): void {
  app.post('/v1/recordings', async (req, reply) => {
    const body = (req.body ?? {}) as StartBody
    if (!body.guildId || !body.voiceChannelId) {
      return reply.status(400).send({ error: 'guildId and voiceChannelId are required' })
    }
    let outcome: StartOutcome
    try {
      outcome = await startRecording(deps, {
        guildId: body.guildId,
        voiceChannelId: body.voiceChannelId,
        textChannelId: body.textChannelId,
        threadId: body.threadId,
        transcription: body.transcription,
        invokerUserId: body.invokerUserId,
        scheduledEndAt: typeof body.scheduledEndAt === 'string' ? body.scheduledEndAt : undefined,
        discordEventId: typeof body.discordEventId === 'string' ? body.discordEventId : undefined,
      })
    } catch (err) {
      logger.error({ err }, 'control: start recording failed')
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'start failed' })
    }
    switch (outcome.kind) {
      case 'started':
        return reply.status(201).send({ recordingId: outcome.recordingId })
      case 'guild-conflict':
        return reply.status(409).send({ error: 'guild_conflict', conflictingRecordingId: outcome.conflictingRecordingId })
      case 'channel-outside-guild':
        return reply.status(422).send({ error: 'channel_outside_guild', channel: outcome.channel, message: outcome.message })
      case 'voice-join-failed':
        return reply.status(502).send({ error: 'voice_join_failed' })
    }
  })

  app.post('/v1/recordings/:id/pause', async (req, reply) => {
    const { id } = req.params as { id: string }
    return answer(reply, 204, logger, () => pauseRecording(deps, id))
  })

  app.post('/v1/recordings/:id/resume', async (req, reply) => {
    const { id } = req.params as { id: string }
    return answer(reply, 204, logger, () => resumeRecording(deps, id))
  })

  app.post('/v1/recordings/:id/stop', async (req, reply) => {
    const { id } = req.params as { id: string }
    return answer(reply, 200, logger, () => stopRecording(deps, id))
  })

  app.post('/v1/recordings/:id/prompt-end', async (req, reply) => {
    const { id } = req.params as { id: string }
    return answer(reply, 204, logger, () => promptEnd(deps, id))
  })

  app.post('/v1/recordings/:id/consent', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as ConsentBody
    if (!body.discordUserId || typeof body.consented !== 'boolean') {
      return reply.status(400).send({ error: 'discordUserId and consented are required' })
    }
    const consent = { discordUserId: body.discordUserId, consented: body.consented, remember: body.remember === true }
    return answer(reply, 204, logger, () => pushConsent(deps, id, consent))
  })

  app.get('/v1/recordings/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const session = describeRecording(deps, id)
    if (!session) return reply.status(404).send({ error: 'not_found' })
    return reply.send(session)
  })

  app.get('/v1/recordings', async () => listRecordings(deps))

  app.get('/v1/recordings/:id/webhooks', async (req, reply) => {
    const { id } = req.params as { id: string }
    const audit = await auditWebhooks(deps, id)
    if (audit === null) {
      return reply
        .status(503)
        .send({ error: 'webhook_audit_unavailable', message: 'no active session OR bot lacks MANAGE_WEBHOOKS' })
    }
    return reply.send({ recordingId: id, webhooks: audit })
  })

  app.post('/v1/recordings/:id/webhooks/sweep', async (req, reply) => {
    const { id } = req.params as { id: string }
    const result = await sweepWebhooks(deps, id)
    if (result === null) return reply.status(404).send({ error: 'not_found' })
    if (result.unavailable) {
      return reply
        .status(503)
        .send({ error: 'webhook_sweep_unavailable', message: 'bot lacks MANAGE_WEBHOOKS or fetch failed' })
    }
    return reply.send({ recordingId: id, ...result })
  })
}
