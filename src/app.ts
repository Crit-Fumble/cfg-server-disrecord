/**
 * HTTP control server for the `serve`-mode container.
 *
 * Two binds, picked by deployment mode:
 *   Self-host  — `127.0.0.1`. Auth is the static `CONTROL_TOKEN` (or open
 *                when unset; acceptable on a localhost bind).
 *   CFG-hosted — `0.0.0.0`, so core-server can reach the published port.
 *                Auth is the per-session JWT (see `plugins/control-auth.ts`).
 *
 * `routes/routes.ts` registers the routes: the recordings, the container's own settings (writable self-host and
 * READ-ONLY when CFG-hosted) and, self-host only, the dashboard.
 */

import Fastify, { type FastifyInstance } from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { assertOpenSurfaceBindIsSafe } from '@/config/open-surface-bind.js'
import { registerControlAuth, type ControlAuthResult } from '@/plugins/control-auth.js'
import { registerRoutes } from '@/routes/routes.js'
import type { SettingsStore } from '@/services/settings/settings-store.js'
import type { RecordingService } from '@/services/recording/recording-service.js'
import type { Logger } from '@/clients/logger/logger.js'

/** Requests per client address per minute, far above what core-server sends a worker. */
export const CONTROL_REQUESTS_PER_MINUTE = 300

export interface ControlServerParams {
  service: RecordingService
  port: number
  /**
   * Per-request authenticator built by `createControlAuthenticator`. It
   * decides whether a given Authorization header is acceptable.
   */
  authenticate: (authHeader: string | undefined) => Promise<ControlAuthResult>
  /**
   * Bind host. `127.0.0.1` for self-host, `0.0.0.0` when CFG-hosted (so
   * core-server can reach the published port).
   */
  host: string
  /**
   * Serve the built-in self-host dashboard at `/` (#9). Self-host ONLY —
   * CFG-hosted must leave it off: core-server owns that surface, and the
   * container isn't reachable from a browser there anyway.
   */
  dashboard?: boolean
  /**
   * Static control token, when one is configured. Only used to check that a
   * dashboard is never served unauthenticated off a non-loopback bind — the
   * request-level check lives in `authenticate`.
   */
  controlToken?: string
  /**
   * The container's own settings document. Its routes register under `/v1/`
   * alongside the recording ones.
   */
  settingsStore: SettingsStore
  /**
   * Refuse settings WRITES. True when CFG-hosted, where core-server owns the
   * file — see the single-writer note in `routes/settings.ts`.
   */
  settingsReadOnly: boolean
  /**
   * Observe every route as it registers.
   *
   * This exists for the credential guard test, and it is deliberately a hook
   * rather than a hard-coded route list in the test: the guard's whole value is
   * that it fails automatically the day someone adds a route that echoes
   * config. A list would go stale silently, which is the failure mode the guard
   * is meant to prevent. Unused in production.
   */
  onRoute?: (route: { method: string | string[]; url: string }) => void
  logger: Logger
}

/**
 * Build + start the control server. Returns the Fastify instance so the
 * caller can `close()` it on shutdown.
 */
export async function startControlServer(params: ControlServerParams): Promise<FastifyInstance> {
  const { service, port, authenticate, host, logger } = params
  const app = Fastify({ logger: false })
  // One request budget per client address for every route but /healthz, which core-server polls. An app-level hook
  // added before the auth hook below, so a refused token still counts against it.
  await app.register(rateLimit, { global: false })
  app.addHook(
    'onRequest',
    app.rateLimit({
      max: CONTROL_REQUESTS_PER_MINUTE,
      timeWindow: '1 minute',
      allowList: (req) => req.routeOptions?.url === '/healthz',
    }),
  )

  // Fail at boot rather than serving an open recording surface. No-op unless
  // the dashboard is on — see assertOpenSurfaceBindIsSafe.
  if (params.dashboard) assertOpenSurfaceBindIsSafe(host, params.controlToken)
  // Same question for settings writes. Today both are gated on `!cfgHosted`, so
  // this cannot fire independently — it is here so the two stay honest if that
  // ever stops being true, rather than relying on the flags coinciding.
  if (!params.settingsReadOnly) {
    assertOpenSurfaceBindIsSafe(host, params.controlToken, 'settings write API')
  }

  if (params.onRoute) app.addHook('onRoute', params.onRoute)

  registerControlAuth(app, authenticate, logger)
  registerRoutes(app, {
    service,
    settingsStore: params.settingsStore,
    settingsReadOnly: params.settingsReadOnly,
    dashboard: params.dashboard,
    logger,
  })
  if (params.dashboard) logger.info({ url: `http://${host}:${port}/` }, 'self-host dashboard enabled')

  await app.listen({ host, port })
  logger.info({ host, port }, 'control server listening')
  return app
}
