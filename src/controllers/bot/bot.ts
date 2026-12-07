import type { RecordingService } from '@/services/recording/recording-service.js'

/** What the bot's use cases read. */
export interface BotDeps {
  service: RecordingService
}

/** Whether the bot is connected, and how many recordings run. */
export function readHealth(deps: BotDeps) {
  return { ok: true, botReady: deps.service.botReady, activeRecordings: deps.service.activeCount }
}

/** The guilds the bot is in, with their voice and text channels, from the gateway cache. */
export function listGuilds(deps: BotDeps) {
  return { guilds: deps.service.listGuilds() }
}

/** The bot's boot state, for the dashboard. */
export function readDiagnostics(deps: BotDeps) {
  return deps.service.diagnostics()
}
