/**
 * Control-API surface for the container's own settings.
 *
 * Registered under `/v1/`, so it inherits the control server's existing auth
 * hook unchanged — there is no second auth model here, and adding one would be
 * the wrong shape (see "Authorization" below).
 *
 *   GET    /v1/worlds                              every configured guild
 *   GET    /v1/worlds/:guildId                     one world
 *   PUT    /v1/worlds/:guildId/defaults            world-level defaults
 *   GET    /v1/worlds/:guildId/scenes/:channelId   { effective, override }
 *   PUT    /v1/worlds/:guildId/scenes/:channelId   one channel's override
 *   DELETE /v1/worlds/:guildId/scenes/:channelId   clear the override
 *   GET    /v1/worlds/:guildId/grants              optional access grants
 *   PUT    /v1/worlds/:guildId/grants              replace them wholesale
 *   GET    /v1/settings/export                     the whole document, as a download
 *   PUT    /v1/settings/import                     replace the whole document
 *
 * `keywords`, `keyterms` and `threadNameTemplate` are LIVE — the session
 * controller resolves them per recording and they win over the platform's
 * session policy. The rest are stored faithfully and not yet read.
 *
 * ## PUT, not PATCH
 *
 * Whole-object replace of a very small object. Merge-patch semantics — where
 * `undefined` leaves a field alone and `null` clears it — is where most of the
 * complexity in core-server's equivalent route lives, and the client already
 * holds the complete object in form state. PUT costs the caller nothing and is
 * idempotent.
 *
 * ## `/v1/guilds` is a different question and stays separate
 *
 * That route (dashboard.ts) answers *what channels exist*, live from the
 * Discord gateway cache. These answer *what is configured*, from disk. Merging
 * them would couple reading your own settings to gateway liveness, so a Discord
 * hiccup would break the settings screen. Keep them apart.
 *
 * ## Authorization: deliberately none beyond the existing token
 *
 * The container has no identity concept, and this does not add one. Whoever
 * holds the control credential may read and write every world — which is
 * already the rule for `POST /v1/recordings`, a route that starts a recording
 * in any guild the bot is in. A per-user ACL on a keyword list, while
 * start-recording stayed token-only, would be incoherent security theatre.
 *
 * ## ⚠️ Single writer
 *
 * Self-host  → the CONTAINER writes (this API, and the dashboard on top of it).
 * CFG-hosted → CORE-SERVER writes, directly to the file; this API is READ-ONLY.
 *
 * `readOnly` enforces the hosted half: every write verb answers 405. Two
 * writers would need reconciling, and a whole-document replace means the loser
 * of a race loses everything, not one field. This mirrors `ConsentSync`, which
 * is likewise never constructed CFG-hosted for the same reason.
 *
 * Core writes the file rather than calling this API because the hosted
 * container only exists *during a recording*, and settings are edited between
 * them — an API-only write path would serve the minority case and be
 * unavailable for the majority.
 */

import type { FastifyInstance, FastifyReply } from 'fastify'
import {
  clearScene,
  exportSettings,
  importSettings,
  listWorlds,
  readGrants,
  readScene,
  readWorld,
  replaceGrants,
  setScene,
  setWorldDefaults,
  type SettingsDeps,
  type WriteFailed,
} from '@/controllers/settings/settings.js'
import { isSnowflake } from '@/utils/snowflake.js'
import type { Logger } from '@/clients/logger/logger.js'

export interface SettingsRoutesOptions {
  /**
   * Refuse every write. TRUE when CFG-hosted, where core-server owns the file.
   * See the single-writer note above.
   */
  readOnly: boolean
  logger: Logger
}

const READ_ONLY_BODY = {
  error: 'read_only',
  message:
    'This container does not own its settings — core-server does. Edit them through the ' +
    'platform; the container reads the file it is given.',
} as const

/**
 * Answer a write that never reached disk with a status that says what happened: 409 when the file on disk is
 * unreadable and refuses to be overwritten, 500 when the write itself failed. Answering 200 for a change that never
 * reached disk is the worst outcome available here, so neither case is swallowed.
 *
 * Answered per handler rather than through `app.setErrorHandler`, because these routes register onto the SHARED
 * control-server instance: an error handler here would take over the recording routes' own answers too.
 */
function writeFailed(reply: FastifyReply, failed: WriteFailed): FastifyReply {
  return reply
    .status(failed.reason === 'locked' ? 409 : 500)
    .send({ error: `settings_write_${failed.reason}`, message: failed.message })
}

export function registerSettingsRoutes(
  app: FastifyInstance,
  store: SettingsDeps['store'],
  opts: SettingsRoutesOptions,
): void {
  const { readOnly, logger } = opts
  const deps: SettingsDeps = { store, logger }

  /**
   * Guard a write verb. Returns true when the request has been answered.
   *
   * 405 carries an `Allow` header — RFC 9110 requires it, and it is the only
   * thing that tells a client what it CAN do here instead of just what it
   * cannot.
   */
  function refusedForReadOnly(reply: FastifyReply): boolean {
    if (!readOnly) return false
    void reply.status(405).header('allow', 'GET').send(READ_ONLY_BODY)
    return true
  }

  // ── Reads ────────────────────────────────────────────────────────────────

  app.get('/v1/worlds', async () => listWorlds(deps))

  app.get('/v1/worlds/:guildId', async (req, reply) => {
    const { guildId } = req.params as { guildId: string }
    if (!isSnowflake(guildId)) return reply.status(400).send({ error: 'invalid_guild_id' })
    const world = await readWorld(deps, guildId)
    if (!world) return reply.status(404).send({ error: 'not_found' })
    return reply.send(world)
  })

  app.get('/v1/worlds/:guildId/scenes/:channelId', async (req, reply) => {
    const { guildId, channelId } = req.params as { guildId: string; channelId: string }
    if (!isSnowflake(guildId) || !isSnowflake(channelId)) {
      return reply.status(400).send({ error: 'invalid_id' })
    }
    return reply.send(await readScene(deps, guildId, channelId))
  })

  app.get('/v1/worlds/:guildId/grants', async (req, reply) => {
    const { guildId } = req.params as { guildId: string }
    if (!isSnowflake(guildId)) return reply.status(400).send({ error: 'invalid_guild_id' })
    return reply.send(await readGrants(deps, guildId))
  })

  app.get('/v1/settings/export', async (_req, reply) => {
    // A download, not an API payload: the operator saves this, edits it, and uploads it back.
    return reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', 'attachment; filename="disrecord-settings.json"')
      .send(JSON.stringify(await exportSettings(deps), null, 2))
  })

  // ── Writes ───────────────────────────────────────────────────────────────

  app.put('/v1/worlds/:guildId/defaults', async (req, reply) => {
    if (refusedForReadOnly(reply)) return
    const { guildId } = req.params as { guildId: string }
    if (!isSnowflake(guildId)) return reply.status(400).send({ error: 'invalid_guild_id' })
    const outcome = await setWorldDefaults(deps, guildId, req.body)
    if (outcome.kind === 'write-failed') return writeFailed(reply, outcome)
    return reply.send({ defaults: outcome.defaults })
  })

  app.put('/v1/worlds/:guildId/scenes/:channelId', async (req, reply) => {
    if (refusedForReadOnly(reply)) return
    const { guildId, channelId } = req.params as { guildId: string; channelId: string }
    if (!isSnowflake(guildId) || !isSnowflake(channelId)) {
      return reply.status(400).send({ error: 'invalid_id' })
    }
    const outcome = await setScene(deps, guildId, channelId, req.body)
    if (outcome.kind === 'write-failed') return writeFailed(reply, outcome)
    return reply.send({ effective: outcome.effective, override: outcome.override })
  })

  app.delete('/v1/worlds/:guildId/scenes/:channelId', async (req, reply) => {
    if (refusedForReadOnly(reply)) return
    const { guildId, channelId } = req.params as { guildId: string; channelId: string }
    if (!isSnowflake(guildId) || !isSnowflake(channelId)) {
      return reply.status(400).send({ error: 'invalid_id' })
    }
    const outcome = await clearScene(deps, guildId, channelId)
    if (outcome.kind === 'write-failed') return writeFailed(reply, outcome)
    return reply.status(204).send()
  })

  app.put('/v1/worlds/:guildId/grants', async (req, reply) => {
    if (refusedForReadOnly(reply)) return
    const { guildId } = req.params as { guildId: string }
    if (!isSnowflake(guildId)) return reply.status(400).send({ error: 'invalid_guild_id' })
    const body = req.body as { grants?: unknown } | undefined
    const raw = Array.isArray(body) ? body : body?.grants
    if (!Array.isArray(raw)) return reply.status(400).send({ error: 'grants_array_required' })
    const outcome = await replaceGrants(deps, guildId, raw)
    if (outcome.kind === 'write-failed') return writeFailed(reply, outcome)
    return reply.send({ grants: outcome.grants })
  })

  app.put('/v1/settings/import', async (req, reply) => {
    if (refusedForReadOnly(reply)) return
    if (!req.body || typeof req.body !== 'object') {
      return reply.status(400).send({ error: 'invalid_document' })
    }
    const outcome = await importSettings(deps, req.body)
    if (outcome.kind === 'write-failed') return writeFailed(reply, outcome)
    return reply.send({ worlds: outcome.worlds })
  })
}
