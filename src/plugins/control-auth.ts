/**
 * Control-API authentication.
 *
 * Two modes, picked by which credential the container was started with:
 *
 *   Self-host  — a static `CONTROL_TOKEN`. Every `/v1/*` request must carry
 *                `Authorization: Bearer <CONTROL_TOKEN>`. When no token is
 *                set the API is open (acceptable on a 127.0.0.1 bind).
 *
 *   CFG-hosted — the per-session JWT (`CORE_SERVER_TOKEN`). core-server
 *                minted this JWT — scope='disrecord-worker' + installationId
 *                claim, HS256 over AUTH_SECRET (see core-server
 *                `src/services/disrecord/worker-token.ts`) — and injected it into the
 *                container at spawn. When core-server later calls the
 *                control API it forwards the SAME JWT as the bearer, so the
 *                container authenticates by constant-time-comparing the
 *                inbound bearer against its own copy.
 *
 *                The container never receives AUTH_SECRET, so it cannot
 *                re-verify the HS256 signature. It does not need to: the
 *                token is unique per session and only core-server + this
 *                container ever hold it, so a byte-exact match already
 *                proves the caller is core-server. We additionally decode
 *                (un-verified) the JWT body to assert scope + installationId
 *                match — a cheap structural sanity check that catches a
 *                stale/cross-wired token, matching the claim shape
 *                `worker-token.ts` produces.
 *
 * `createControlAuthenticator` returns a pure predicate; `registerControlAuth` runs it on every `/v1/*` request.
 */

import { timingSafeEqual } from 'node:crypto'
import { decodeJwt } from 'jose'
import type { FastifyInstance } from 'fastify'
import type { CfgHostedConfig } from '@/config/standalone.js'
import type { Logger } from '@/clients/logger/logger.js'

/** Worker scope claim — must match core-server's `DISRECORD_WORKER_SCOPE`. */
export const DISRECORD_WORKER_SCOPE = 'disrecord-worker' as const

export interface ControlAuthResult {
  ok: boolean
  /** Reason on failure — for logging only, never returned to the client. */
  reason?: string
}

export interface ControlAuthParams {
  /** CFG-hosted config — when present, per-session-JWT mode. */
  cfg?: CfgHostedConfig
  /** Static control token — self-host mode. */
  controlToken?: string
}

/** Constant-time string compare that tolerates length mismatch. */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

/**
 * Build the control-API authenticator.
 *
 * Precedence: CFG-hosted JWT check wins when `cfg` is present; otherwise the
 * static-token check; otherwise (neither set) every request is allowed —
 * only safe on the 127.0.0.1 bind, which `app.ts` enforces for
 * exactly this case.
 */
export function createControlAuthenticator(
  params: ControlAuthParams,
): (authHeader: string | undefined) => Promise<ControlAuthResult> {
  const { cfg, controlToken } = params

  // CFG-hosted: the inbound bearer must be the exact per-session JWT.
  if (cfg) {
    return async (authHeader) => {
      if (!authHeader?.startsWith('Bearer ')) {
        return { ok: false, reason: 'missing bearer' }
      }
      const token = authHeader.slice('Bearer '.length).trim()
      if (!safeEqual(token, cfg.coreServerToken)) {
        return { ok: false, reason: 'token mismatch' }
      }
      // Structural sanity check on the (already-authenticated) token.
      try {
        const claims = decodeJwt(token)
        if (claims.scope !== DISRECORD_WORKER_SCOPE) {
          return { ok: false, reason: 'wrong scope' }
        }
        if (claims.installationId !== cfg.installationId) {
          return { ok: false, reason: 'installation mismatch' }
        }
      } catch {
        return { ok: false, reason: 'malformed jwt' }
      }
      return { ok: true }
    }
  }

  // Self-host: static token (or open when unset).
  return async (authHeader) => {
    if (!controlToken) return { ok: true }
    if (!authHeader?.startsWith('Bearer ')) {
      return { ok: false, reason: 'missing bearer' }
    }
    const token = authHeader.slice('Bearer '.length).trim()
    if (!safeEqual(token, controlToken)) {
      return { ok: false, reason: 'bad control token' }
    }
    return { ok: true }
  }
}

/** Refuse a `/v1/*` request whose Authorization header `authenticate` does not accept, with a 401. */
export function registerControlAuth(
  app: FastifyInstance,
  authenticate: (authHeader: string | undefined) => Promise<ControlAuthResult>,
  logger: Logger,
): void {
  // Auth — applied to every /v1/* route. `/healthz` stays open so core-server
  // (and Docker healthchecks) can poll readiness before they hold a token.
  //
  // ⛔ MATCH ON THE ROUTE PATTERN, NEVER ON `req.url`.
  //
  // Fastify decodes the path when ROUTING but leaves `req.url` exactly as it
  // arrived. So `GET /%76%31/settings/export` routed to `/v1/settings/export`
  // while `req.url.startsWith('/v1/')` was FALSE — the hook returned early and
  // the handler ran with no auth at all. That was an unauthenticated bypass on
  // every control route, including starting and stopping recordings, and it
  // mattered most CFG-hosted, where the container binds 0.0.0.0 and any
  // neighbor on the docker network could reach it.
  //
  // `routeOptions.url` is the matched pattern — already decoded, already
  // canonical, and immune to any encoding trick that still routes here. It is
  // `undefined` when nothing matched, which is a 404 with no handler to guard.
  app.addHook('onRequest', async (req, reply) => {
    const routePattern = req.routeOptions?.url
    if (!routePattern || !routePattern.startsWith('/v1/')) return
    const result = await authenticate(req.headers.authorization)
    if (!result.ok) {
      logger.warn({ url: req.url, reason: result.reason }, 'control: request rejected')
      await reply.status(401).send({ error: 'unauthorized' })
    }
  })
}
