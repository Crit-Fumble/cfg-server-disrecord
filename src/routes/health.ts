import type { FastifyInstance } from 'fastify'
import type { RecordingService } from '@/services/recording/recording-service.js'

/** `GET /healthz` → `{ ok, botReady, activeRecordings }`, with no token: core-server and Docker poll it. */
export function registerHealthRoute(app: FastifyInstance, service: RecordingService): void {
  app.get('/healthz', async () => ({
    ok: true,
    botReady: service.botReady,
    activeRecordings: service.activeCount,
  }))
}
