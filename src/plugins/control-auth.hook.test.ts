/**
 * The control API's token check on every `/v1/*` request, through the server.
 */
import type { FastifyInstance } from 'fastify'
import { startControlServer } from '@/app.js'
import { createControlAuthenticator } from '@/plugins/control-auth.js'
import type { RecordingService } from '@/services/recording/recording-service.js'
import { logger } from '@/clients/logger/logger.js'
import { testSettingsStore } from '@tests/helpers/settings.js'

/** Minimal RecordingService stand-in. */
function fakeService(overrides: Partial<RecordingService> = {}): RecordingService {
  const base = {
    botReady: true,
    activeCount: 0,
    start: jest.fn(async () => 'rec-new'),
    pause: jest.fn(),
    resume: jest.fn(),
    stop: jest.fn(),
    pushConsent: jest.fn(),
    describe: jest.fn(() => null),
    list: jest.fn(() => []),
  }
  return { ...base, ...overrides } as unknown as RecordingService
}

async function makeServer(service: RecordingService, token?: string): Promise<FastifyInstance> {
  return startControlServer({
    service,
    port: 0,
    host: '127.0.0.1',
    authenticate: createControlAuthenticator({ controlToken: token }),
    settingsStore: testSettingsStore(),
    settingsReadOnly: true,
    logger,
  })
}

describe('control server', () => {
  let app: FastifyInstance | null = null

  afterEach(async () => {
    if (app) await app.close()
    app = null
  })

  describe('auth (static control token)', () => {
    it('allows /healthz without a token even when auth is enabled', async () => {
      app = await makeServer(fakeService(), 'secret')
      const res = await app.inject({ method: 'GET', url: '/healthz' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({ ok: true, botReady: true })
    })

    // ⛔ REGRESSION GUARD: percent-encoding the prefix must not skip auth.
    //
    // Fastify decodes the path when ROUTING but leaves `req.url` as it arrived,
    // so `GET /%76%31/recordings` reaches the handler while a
    // `req.url.startsWith('/v1/')` test says false — every control route
    // callable with no credential: start a recording, stop someone else's,
    // read the settings document. Worst CFG-hosted, where the container binds
    // 0.0.0.0 and any neighbor on the docker network could reach it.
    //
    // The hook keys off `routeOptions.url`, the decoded matched pattern.
    it.each([
      ['/%76%31/recordings', 'percent-encoded v1'],
      ['/%76%31/settings/export', 'percent-encoded v1, settings'],
      ['/v%31/recordings', 'partially encoded'],
    ])('rejects %s (%s) — encoding must not bypass auth', async (url) => {
      app = await makeServer(fakeService(), 'secret')
      const res = await app.inject({ method: 'GET', url })
      // 401 (guarded) or 404 (no such route) are both fine. 200 is the bug.
      expect([401, 404]).toContain(res.statusCode)
    })

    it('rejects /v1/* without the bearer token when auth is enabled', async () => {
      app = await makeServer(fakeService(), 'secret')
      const res = await app.inject({ method: 'GET', url: '/v1/recordings' })
      expect(res.statusCode).toBe(401)
    })

    it('rejects /v1/* with the wrong bearer token', async () => {
      app = await makeServer(fakeService(), 'secret')
      const res = await app.inject({
        method: 'GET',
        url: '/v1/recordings',
        headers: { authorization: 'Bearer wrong' },
      })
      expect(res.statusCode).toBe(401)
    })

    it('accepts /v1/* with the correct bearer token', async () => {
      app = await makeServer(fakeService(), 'secret')
      const res = await app.inject({
        method: 'GET',
        url: '/v1/recordings',
        headers: { authorization: 'Bearer secret' },
      })
      expect(res.statusCode).toBe(200)
    })

    it('allows /v1/* unauthenticated when no token is configured', async () => {
      app = await makeServer(fakeService())
      const res = await app.inject({ method: 'GET', url: '/v1/recordings' })
      expect(res.statusCode).toBe(200)
    })
  })
})
