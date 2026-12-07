import type { FastifyInstance } from 'fastify'
import { readHealth, type BotDeps } from '@/controllers/bot/bot.js'

/** `GET /healthz` → `{ ok, botReady, activeRecordings }`, with no token: core-server and Docker poll it. */
export function registerHealthRoute(app: FastifyInstance, deps: BotDeps): void {
  app.get('/healthz', async () => readHealth(deps))
}
