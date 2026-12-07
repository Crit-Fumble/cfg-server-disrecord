import type { FastifyInstance } from 'fastify'
import { registerHealthRoute } from '@/routes/health.js'
import { registerRecordingRoutes } from '@/routes/recordings.js'
import { registerSettingsRoutes } from '@/routes/settings.js'
import { registerDashboard } from '@/routes/dashboard.js'
import type { RecordingsDeps } from '@/controllers/recordings/recordings.js'
import type { SettingsDeps } from '@/controllers/settings/settings.js'
import type { Logger } from '@/clients/logger/logger.js'

export interface RoutesParams {
  service: RecordingsDeps['service']
  settingsStore: SettingsDeps['store']
  /** Refuse settings writes: core-server owns the file when CFG-hosted. */
  settingsReadOnly: boolean
  /** Serve the self-host dashboard. */
  dashboard?: boolean
  logger: Logger
}

/** Register every route of the control API. */
export function registerRoutes(app: FastifyInstance, params: RoutesParams): void {
  const { service } = params
  registerHealthRoute(app, { service })
  registerRecordingRoutes(app, { service }, params.logger)

  // The container's own guild/channel settings. Registered in BOTH modes —
  // reads are how core-server and the dashboard see the config — with writes
  // gated inside by `readOnly`.
  registerSettingsRoutes(app, params.settingsStore, { readOnly: params.settingsReadOnly, logger: params.logger })

  // Self-host dashboard (#9) — registered last, and only when enabled, so the
  // CFG-hosted container has no such route at all rather than a hidden one.
  if (params.dashboard) registerDashboard(app, { service })
}
