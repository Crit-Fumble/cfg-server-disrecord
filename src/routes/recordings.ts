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
import { ChannelOutsideGuildError, GuildConflictError, SessionNotFoundError } from '@/services/recording/recording-service.js'
import { VoiceJoinError } from '@/services/voice/voice-capture.js'
import type { RecordingService } from '@/services/recording/recording-service.js'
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

export function registerRecordingRoutes(app: FastifyInstance, service: RecordingService, logger: Logger): void {
  app.post('/v1/recordings', async (req, reply) => {
    const body = (req.body ?? {}) as StartBody
    if (!body.guildId || !body.voiceChannelId) {
      return reply.status(400).send({ error: 'guildId and voiceChannelId are required' })
    }
    try {
      const recordingId = await service.start({
        guildId: body.guildId,
        voiceChannelId: body.voiceChannelId,
        textChannelId: body.textChannelId,
        threadId: body.threadId,
        transcription: body.transcription,
        invokerUserId: body.invokerUserId,
        scheduledEndAt: typeof body.scheduledEndAt === 'string' ? body.scheduledEndAt : undefined,
        discordEventId: typeof body.discordEventId === 'string' ? body.discordEventId : undefined,
      })
      return reply.status(201).send({ recordingId })
    } catch (err) {
      if (err instanceof GuildConflictError) {
        return reply.status(409).send({ error: 'guild_conflict', conflictingRecordingId: err.conflictingRecordingId })
      }
      if (err instanceof ChannelOutsideGuildError) {
        return reply.status(422).send({ error: 'channel_outside_guild', channel: err.channel, message: err.message })
      }
      if (err instanceof VoiceJoinError) {
        return reply.status(502).send({ error: 'voice_join_failed' })
      }
      logger.error({ err }, 'control: start recording failed')
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'start failed' })
    }
  })

  app.post('/v1/recordings/:id/pause', async (req, reply) => {
    const { id } = req.params as { id: string }
    try {
      service.pause(id)
      return reply.status(204).send()
    } catch (err) {
      return notFoundOr500(reply, err, logger)
    }
  })

  app.post('/v1/recordings/:id/resume', async (req, reply) => {
    const { id } = req.params as { id: string }
    try {
      service.resume(id)
      return reply.status(204).send()
    } catch (err) {
      return notFoundOr500(reply, err, logger)
    }
  })

  app.post('/v1/recordings/:id/stop', async (req, reply) => {
    const { id } = req.params as { id: string }
    try {
      // Block until runStop completes — mix + upload + Discord post +
      // cleanup all run synchronously from the caller's perspective. The
      // caller (core-server) is what kills the container afterward, so
      // returning early here causes the container to be killed mid-
      // delivery. Returns 200 on full completion. The caller-side fetch
      // timeout (10 min in core-server's controlStop) bounds the wait.
      await service.stop(id)
      return reply.status(200).send()
    } catch (err) {
      return notFoundOr500(reply, err, logger)
    }
  })

  // The platform's relay for "the Discord event ended": post the one-button
  // end prompt into the thread. The worker decides what happens next (a click
  // ends it; unanswered, it ends only if the channel is empty) — see
  // SessionController.promptEnd. Idempotent while a prompt is on screen.
  app.post('/v1/recordings/:id/prompt-end', async (req, reply) => {
    const { id } = req.params as { id: string }
    try {
      await service.promptEnd(id, 'event-ended')
      return reply.status(204).send()
    } catch (err) {
      return notFoundOr500(reply, err, logger)
    }
  })

  // CFG-hosted consent push. core-server upserts the RecordingConsent row,
  // then POSTs here so the live consent gate honors the change immediately.
  // Idempotent on the worker side (ConsentManager apply* are idempotent).
  app.post('/v1/recordings/:id/consent', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as ConsentBody
    if (!body.discordUserId || typeof body.consented !== 'boolean') {
      return reply.status(400).send({ error: 'discordUserId and consented are required' })
    }
    try {
      service.pushConsent(id, body.discordUserId, body.consented, body.remember === true)
      return reply.status(204).send()
    } catch (err) {
      return notFoundOr500(reply, err, logger)
    }
  })

  app.get('/v1/recordings/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const session = service.describe(id)
    if (!session) return reply.status(404).send({ error: 'not_found' })
    return reply.send(session)
  })

  app.get('/v1/recordings', async () => service.list())

  // ── Webhook hygiene ────────────────────────────────────────────────────
  // GET  /v1/recordings/:id/webhooks       → categorized list of all
  //        cfg-resesh-* webhooks in the session's destination channel
  //        (kind = mine | recording-stale | resesh-other-feature | foreign).
  //        Useful for ops to see what's eating the channel's 15-webhook
  //        cap before deciding to sweep.
  // POST /v1/recordings/:id/webhooks/sweep → delete stale cfg-resesh-rec-*
  //        webhooks (any recordingId != this session's). Leaves other-
  //        feature ReSesh webhooks (e.g. future CiC) and foreign
  //        integrations alone. Returns the sweep result counts.
  // Both run against the active session's destination channel; cross-
  //        channel cleanup is an out-of-band admin task.
  app.get('/v1/recordings/:id/webhooks', async (req, reply) => {
    const { id } = req.params as { id: string }
    const audit = await service.auditWebhooks(id)
    if (audit === null) {
      return reply
        .status(503)
        .send({ error: 'webhook_audit_unavailable', message: 'no active session OR bot lacks MANAGE_WEBHOOKS' })
    }
    return reply.send({ recordingId: id, webhooks: audit })
  })

  app.post('/v1/recordings/:id/webhooks/sweep', async (req, reply) => {
    const { id } = req.params as { id: string }
    const result = await service.sweepWebhooks(id)
    if (result === null) return reply.status(404).send({ error: 'not_found' })
    if (result.unavailable) {
      return reply
        .status(503)
        .send({ error: 'webhook_sweep_unavailable', message: 'bot lacks MANAGE_WEBHOOKS or fetch failed' })
    }
    return reply.send({ recordingId: id, ...result })
  })
}

function notFoundOr500(
  reply: FastifyReply,
  err: unknown,
  logger: Logger,
): FastifyReply {
  if (err instanceof SessionNotFoundError) {
    return reply.status(404).send({ error: 'not_found' })
  }
  logger.error({ err }, 'control: request failed')
  return reply.status(500).send({ error: err instanceof Error ? err.message : 'request failed' })
}
