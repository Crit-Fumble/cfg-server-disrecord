/**
 * Control-API consent push must actually flip the capture gate — in BOTH
 * hosting modes.
 *
 * Regression guard for #7: a `pushConsent` that delegates solely to
 * `consentSync` — only constructed when `cfg` is present — is a no-op in
 * self-host mode: the optional chain evaporates and
 * `POST /v1/recordings/:id/consent` returns 204 having changed nothing. Because
 * `pcm-capture` gates every write on `isConsented`, the recording then captures
 * zero bytes with no error anywhere — the failure surfaces only as
 * `speakerCount: 0` and "nothing recorded".
 *
 * The contract under test is mode-independent: a pushed consent update flips
 * `ConsentManager`, whether or not the CFG-hosted bridge exists.
 */

jest.mock('@/services/voice/voice-capture/voice-capture.js', () => ({
  VoiceCapture: jest.fn().mockImplementation(() => ({
    join: jest.fn(async () => undefined),
    leave: jest.fn(),
  })),
}))

jest.mock('@/services/recording/pcm-capture.js', () => ({
  PcmCapture: jest.fn().mockImplementation(() => ({
    onSessionStop: jest.fn(async () => undefined),
    getResult: jest.fn(() => null),
    speakerCount: 0,
    setPaused: jest.fn(),
  })),
}))

jest.mock('@/services/recording/recording-session/recording-session.js', () => ({
  RecordingSession: jest.fn().mockImplementation(() => ({
    addConsentedUser: jest.fn(),
    addDeclinedUser: jest.fn(),
    stop: jest.fn(async () => undefined),
    setPaused: jest.fn(),
  })),
}))

jest.mock('@/clients/deepgram/token-provider.js', () => ({
  buildDeepgramTokenProvider: jest.fn(() => null),
}))

jest.mock('@/services/discord/speaker-webhook.js', () => ({
  SpeakerWebhookManager: jest.fn().mockImplementation(() => ({
    init: jest.fn(async () => undefined),
    cleanup: jest.fn(async () => undefined),
  })),
}))

jest.mock('@/services/discord/thread-poster.js', () => ({
  createRecordingThread: jest.fn(async () => 'thread-123'),
  postRecording: jest.fn(async () => undefined),
  tempDirOf: jest.fn(() => '/tmp'),
}))

import { tmpdir } from 'node:os'
import { testSettingsStore } from '@tests/helpers/settings.js'
import { join } from 'node:path'
import { SessionRunner } from '@/services/recording/session-runner/session-runner.js'
import { type SessionRunnerParams } from '@/services/recording/session-runner/params.js'
import type { CfgHostedConfig } from '@/config/standalone.js'
import type { ConsentManager } from '@/services/consent/consent-manager/consent-manager.js'
import { DirectDiscordRest } from '@/clients/discord/rest/direct.js'

const silentLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
} as never

const HOSTED: CfgHostedConfig = {
  coreServerUrl: 'http://core:3001',
  coreServerToken: 'jwt-token',
  installationId: 'inst-1',
  userId: 'user-1',
  size: 'small',
}

function fakeClient() {
  return {
    on: jest.fn(),
    off: jest.fn(),
    user: { id: 'bot-self' },
    channels: {
      fetch: jest.fn(async () => ({
        isSendable: () => true,
        send: jest.fn(async () => ({ id: 'msg-1' })),
      })),
    },
  } as never
}

function fakeCore() {
  return {
    fetchSessionPolicy: jest.fn(async () => ({ consentedUserIds: [], speakerNames: {} })),
    postTranscript: jest.fn(),
    postBillingTick: jest.fn(async () => ({ insufficientCoins: false })),
    postRecordingThread: jest.fn(async () => undefined),
    postParticipants: jest.fn(async () => undefined),
  } as never
}

function baseParams(cfg: CfgHostedConfig | undefined): SessionRunnerParams {
  const client = fakeClient()
  return {
    recordingId: 'rec-1',
    client,
    rest: new DirectDiscordRest(client),
    guildId: 'guild-1',
    voiceChannelId: 'vc-1',
    textChannelId: 'tc-1',
    transcription: true,
    deepgramMode: 'disabled',
    deepgramKey: null,
    deepgramModel: 'nova-3',
    deepgramLanguage: 'en',
    chunkMinutes: 0,
    consentStorePath: join(tmpdir(), 'disrecord-test-consent.json'),
    settingsStore: testSettingsStore(),
    sink: {} as never,
    cfg,
    core: fakeCore(),
    logger: silentLogger,
  }
}

/**
 * The pipeline — including the ConsentManager gate and the CFG-hosted
 * consent-sync bridge — is built in `start()`, not the constructor, so the
 * controller must actually be started for this contract to be exercised.
 */
async function startController(cfg: CfgHostedConfig | undefined): Promise<SessionRunner> {
  const controller = new SessionRunner(baseParams(cfg))
  await controller.start()
  return controller
}

/** The capture gate lives on the controller's private ConsentManager. */
function gate(c: SessionRunner): ConsentManager {
  return (c as unknown as { consent: { manager: ConsentManager } }).consent.manager
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('SessionRunner.pushConsent', () => {
  describe('self-host mode (no cfg)', () => {
    it('a pushed consent flips the capture gate', async () => {
      const controller = await startController(undefined)
      expect(gate(controller).isConsented('u1')).toBe(false)

      controller.pushConsent('u1', true)

      expect(gate(controller).isConsented('u1')).toBe(true)
    })

    it('a pushed decline clears an existing consent', async () => {
      const controller = await startController(undefined)
      controller.pushConsent('u1', true)

      controller.pushConsent('u1', false)

      expect(gate(controller).isConsented('u1')).toBe(false)
    })

    it('is idempotent', async () => {
      const controller = await startController(undefined)

      controller.pushConsent('u1', true)
      controller.pushConsent('u1', true)

      expect(gate(controller).isConsented('u1')).toBe(true)
    })
  })

  describe('CFG-hosted mode', () => {
    it('a pushed consent flips the capture gate', async () => {
      const controller = await startController(HOSTED)

      controller.pushConsent('u1', true)

      expect(gate(controller).isConsented('u1')).toBe(true)
    })

    it('a pushed decline clears an existing consent', async () => {
      const controller = await startController(HOSTED)
      controller.pushConsent('u1', true)

      controller.pushConsent('u1', false)

      expect(gate(controller).isConsented('u1')).toBe(false)
    })

    it('still drives the consent-sync bridge for core-server bookkeeping', async () => {
      const controller = await startController(HOSTED)
      const sync = (controller as unknown as { consent: { sync: { applyPushedUpdate: unknown } } }).consent.sync
      const spy = jest.spyOn(sync as never, 'applyPushedUpdate')

      controller.pushConsent('u1', true)

      expect(spy).toHaveBeenCalledWith('u1', true)
    })
  })
})
