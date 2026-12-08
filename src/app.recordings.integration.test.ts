/**
 * The recording routes: what each answers, and what it asks of the recording service.
 */
import type { FastifyInstance } from 'fastify'
import { startControlServer } from '@/app.js'
import { createControlAuthenticator } from '@/plugins/control-auth.js'
import { GuildConflictError, SessionNotFoundError } from '@/services/recording/session-registry.js'
import { ChannelOutsideGuildError } from '@/services/discord/session-channels.js'
import type { RecordingService } from '@/services/recording/recording-service.js'
import { VoiceJoinError } from '@/services/voice/voice-capture/voice-capture.js'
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

  describe('routing', () => {
    it('POST /v1/recordings returns 201 + the recording id', async () => {
      const service = fakeService()
      app = await makeServer(service)
      const res = await app.inject({
        method: 'POST',
        url: '/v1/recordings',
        payload: { guildId: 'g1', voiceChannelId: 'vc1' },
      })
      expect(res.statusCode).toBe(201)
      expect(res.json()).toEqual({ recordingId: 'rec-new' })
      expect(service.start).toHaveBeenCalledWith(
        expect.objectContaining({ guildId: 'g1', voiceChannelId: 'vc1' }),
      )
    })

    it('POST /v1/recordings 400s without guildId / voiceChannelId', async () => {
      app = await makeServer(fakeService())
      const res = await app.inject({ method: 'POST', url: '/v1/recordings', payload: {} })
      expect(res.statusCode).toBe(400)
    })

    it('POST /v1/recordings 409s on a guild conflict', async () => {
      const service = fakeService({
        start: jest.fn(async () => {
          throw new GuildConflictError('rec-existing')
        }) as unknown as RecordingService['start'],
      })
      app = await makeServer(service)
      const res = await app.inject({
        method: 'POST',
        url: '/v1/recordings',
        payload: { guildId: 'g1', voiceChannelId: 'vc1' },
      })
      expect(res.statusCode).toBe(409)
      expect(res.json()).toMatchObject({ conflictingRecordingId: 'rec-existing' })
    })

    it('POST /v1/recordings 422s when the text channel or thread is another guild\'s', async () => {
      const service = fakeService({
        start: jest.fn(async () => {
          throw new ChannelOutsideGuildError('thread')
        }) as unknown as RecordingService['start'],
      })
      app = await makeServer(service)
      const res = await app.inject({
        method: 'POST',
        url: '/v1/recordings',
        payload: { guildId: 'g1', voiceChannelId: 'vc1', threadId: 'th-elsewhere' },
      })
      expect(res.statusCode).toBe(422)
      expect(res.json()).toMatchObject({ error: 'channel_outside_guild', channel: 'thread' })
    })

    it('POST /v1/recordings 502s voice_join_failed, with no detail, when the bot cannot join the voice channel', async () => {
      const service = fakeService({
        start: jest.fn(async () => {
          throw new VoiceJoinError('Cannot fetch guild g1 — bot not invited?')
        }) as unknown as RecordingService['start'],
      })
      app = await makeServer(service)
      const res = await app.inject({
        method: 'POST',
        url: '/v1/recordings',
        payload: { guildId: 'g1', voiceChannelId: 'vc1' },
      })
      expect(res.statusCode).toBe(502)
      expect(res.json()).toEqual({ error: 'voice_join_failed' })
    })

    it('POST /v1/recordings 500s on any other start failure', async () => {
      const service = fakeService({
        start: jest.fn(async () => {
          throw new Error('disk full')
        }) as unknown as RecordingService['start'],
      })
      app = await makeServer(service)
      const res = await app.inject({
        method: 'POST',
        url: '/v1/recordings',
        payload: { guildId: 'g1', voiceChannelId: 'vc1' },
      })
      expect(res.statusCode).toBe(500)
    })

    it('pause / resume / stop hit the service and return 204 / 204 / 200', async () => {
      // Stop blocks until runStop completes (mix + upload + Discord
      // post) so the container isn't killed mid-delivery; the endpoint
      // returns 200 on full completion, never a fire-and-forget 202.
      const service = fakeService()
      app = await makeServer(service)
      expect((await app.inject({ method: 'POST', url: '/v1/recordings/r1/pause' })).statusCode).toBe(204)
      expect((await app.inject({ method: 'POST', url: '/v1/recordings/r1/resume' })).statusCode).toBe(204)
      expect((await app.inject({ method: 'POST', url: '/v1/recordings/r1/stop' })).statusCode).toBe(200)
      expect(service.pause).toHaveBeenCalledWith('r1')
      expect(service.resume).toHaveBeenCalledWith('r1')
      expect(service.stop).toHaveBeenCalledWith('r1')
    })

    it('pause 404s for an unknown recording id', async () => {
      const service = fakeService({
        pause: jest.fn(() => {
          throw new SessionNotFoundError('missing')
        }),
      })
      app = await makeServer(service)
      const res = await app.inject({ method: 'POST', url: '/v1/recordings/missing/pause' })
      expect(res.statusCode).toBe(404)
    })

    it('POST /v1/recordings/:id/consent applies the update and returns 204', async () => {
      const service = fakeService()
      app = await makeServer(service)
      const res = await app.inject({
        method: 'POST',
        url: '/v1/recordings/r1/consent',
        payload: { discordUserId: 'u1', consented: true },
      })
      expect(res.statusCode).toBe(204)
      // `remember` defaults false — matching "Yes, this time only". A DECLINE
      // still persists regardless; that rule lives in the consent manager.
      expect(service.pushConsent).toHaveBeenCalledWith('r1', 'u1', true, false)
    })

    it('POST /v1/recordings/:id/consent forwards remember:true', async () => {
      const service = fakeService()
      app = await makeServer(service)
      const res = await app.inject({
        method: 'POST',
        url: '/v1/recordings/r1/consent',
        payload: { discordUserId: 'u1', consented: true, remember: true },
      })
      expect(res.statusCode).toBe(204)
      expect(service.pushConsent).toHaveBeenCalledWith('r1', 'u1', true, true)
    })

    it('POST /v1/recordings/:id/consent 400s on a malformed body', async () => {
      app = await makeServer(fakeService())
      const res = await app.inject({
        method: 'POST',
        url: '/v1/recordings/r1/consent',
        payload: { discordUserId: 'u1' },
      })
      expect(res.statusCode).toBe(400)
    })

    it('POST /v1/recordings/:id/consent 404s for an unknown recording', async () => {
      const service = fakeService({
        pushConsent: jest.fn(() => {
          throw new SessionNotFoundError('missing')
        }),
      })
      app = await makeServer(service)
      const res = await app.inject({
        method: 'POST',
        url: '/v1/recordings/missing/consent',
        payload: { discordUserId: 'u1', consented: false },
      })
      expect(res.statusCode).toBe(404)
    })

    it('GET /v1/recordings/:id 404s when the session is unknown', async () => {
      app = await makeServer(fakeService())
      const res = await app.inject({ method: 'GET', url: '/v1/recordings/missing' })
      expect(res.statusCode).toBe(404)
    })

    it('GET /v1/recordings/:id returns the session snapshot', async () => {
      const snapshot = {
        recordingId: 'r1',
        guildId: 'g1',
        voiceChannelId: 'vc1',
        status: 'recording' as const,
        startedAt: 123,
        speakerCount: 2,
        consent: { consented: ['u1'], pending: ['u2'], declined: [] },
        paused: false,
        scheduledEndAt: null,
        discordEventId: null,
        humansPresent: 2,
        endPromptPosted: false,
        stopReason: null,
      }
      const service = fakeService({ describe: jest.fn(() => snapshot) })
      app = await makeServer(service)
      const res = await app.inject({ method: 'GET', url: '/v1/recordings/r1' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual(snapshot)
    })
  })
})
