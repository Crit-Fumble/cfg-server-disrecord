/**
 * The control server as a whole: its rate limit, and its refusal to boot as an open surface.
 *
 * Uses Fastify's `inject()` so no real socket is opened.
 */
import type { FastifyInstance } from 'fastify'
import { CONTROL_REQUESTS_PER_MINUTE, startControlServer } from '@/app.js'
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

  describe('rate limit', () => {
    it('answers 429 once one address passes its per-minute budget, wrong token or not', async () => {
      app = await makeServer(fakeService(), 'secret')
      const wrong = { authorization: 'Bearer guess' }
      for (let i = 0; i < CONTROL_REQUESTS_PER_MINUTE; i++) {
        expect((await app.inject({ method: 'GET', url: '/v1/recordings', headers: wrong })).statusCode).toBe(401)
      }
      expect((await app.inject({ method: 'GET', url: '/v1/recordings', headers: wrong })).statusCode).toBe(429)
      expect((await app.inject({ method: 'GET', url: '/v1/recordings', headers: { authorization: 'Bearer secret' } })).statusCode).toBe(429)
    })

    it('never limits /healthz, which core-server polls', async () => {
      app = await makeServer(fakeService(), 'secret')
      for (let i = 0; i <= CONTROL_REQUESTS_PER_MINUTE; i++) {
        expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200)
      }
    })
  })


  describe('open surface on a wide bind', () => {
    it('refuses at boot rather than after the port is listening', async () => {
      await expect(
        startControlServer({
          service: fakeService(),
          port: 0,
          host: '0.0.0.0',
          dashboard: true,
          controlToken: undefined,
          authenticate: createControlAuthenticator({ controlToken: undefined }),
          settingsStore: testSettingsStore(),
          settingsReadOnly: true,
          logger,
        }),
      ).rejects.toThrow(/CONTROL_TOKEN/)
    })
  })
})
