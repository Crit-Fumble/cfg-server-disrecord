/**
 * The container's own settings reach a recording.
 *
 * The settings document is the ONLY operational source — the platform's
 * session policy carries the consent set and nothing else. The rules pinned
 * here:
 *
 *   1. Keywords/keyterms come from the settings store ALONE. Even a policy
 *      that carries legacy keyword fields (an older core-server) must not leak
 *      them into the session — that round-trip is cut deliberately, and the
 *      fake policy below serves them so re-consuming them goes red here.
 *   2. An EMPTY array is a real value, not an absence. A channel that sets
 *      `keywords: []` wants no boosts.
 */

const mockVoiceJoin = jest.fn(async () => undefined)
jest.mock('@/services/voice/voice-capture/voice-capture.js', () => ({
  VoiceCapture: jest.fn().mockImplementation(() => ({ join: mockVoiceJoin, leave: jest.fn() })),
}))

jest.mock('@/services/recording/pcm-capture.js', () => ({
  PcmCapture: jest.fn().mockImplementation(() => ({
    onSessionStop: jest.fn(async () => undefined),
    getResult: jest.fn(() => null),
    speakerCount: 0,
    setPaused: jest.fn(),
  })),
}))

/** Captured so the test can read the keywords the session was built with. */
const mockRecordingSession = jest.fn()
jest.mock('@/services/recording/recording-session/recording-session.js', () => ({
  RecordingSession: jest.fn().mockImplementation((args: unknown) => {
    mockRecordingSession(args)
    return { addConsentedUser: jest.fn(), addDeclinedUser: jest.fn(), stop: jest.fn(async () => undefined), setPaused: jest.fn() }
  }),
}))

jest.mock('@/clients/deepgram/token-provider.js', () => ({ buildDeepgramTokenProvider: jest.fn(() => null) }))

jest.mock('@/services/discord/speaker-webhook.js', () => ({
  SpeakerWebhookManager: jest.fn().mockImplementation(() => ({
    init: jest.fn(async () => undefined),
    cleanup: jest.fn(async () => undefined),
  })),
}))

const mockCreateThread = jest.fn(async (..._args: unknown[]) => 'thread-123')
jest.mock('@/services/discord/thread-poster.js', () => ({
  createRecordingThread: (...args: unknown[]) => mockCreateThread(...args),
  postRecording: jest.fn(async () => undefined),
  tempDirOf: jest.fn(() => '/tmp'),
}))

import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChannelType } from 'discord.js'
import { SessionRunner } from '@/services/recording/session-runner/session-runner.js'
import { type SessionRunnerParams } from '@/services/recording/session-runner/params.js'
import { FileSettingsStore } from '@/services/settings/settings-store.js'
import type { CoreServerClient } from '@/clients/core-server/core-server.js'
import { DirectDiscordRest } from '@/clients/discord/rest/direct.js'

const GUILD = '100000000000000001'
const CHANNEL = '200000000000000002'

const silentLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as never

function fakeClient() {
  return {
    on: jest.fn(),
    off: jest.fn(),
    user: { id: 'bot-self' },
    channels: {
      fetch: jest.fn(async (id: string) =>
        id === CHANNEL ? { type: ChannelType.GuildVoice, name: 'Table 1', members: new Map() } : null,
      ),
    },
  } as never
}

/**
 * A CFG-hosted core client whose policy carries the legacy keyword fields,
 * the way an older core-server's does. Nothing may read them.
 */
function coreWithPolicyKeywords(): CoreServerClient {
  return {
    fetchSessionPolicy: jest.fn(async () => ({
      consentedUserIds: [],
      speakerNames: {},
      keywords: ['policy-kw'],
      keyterms: ['policy-kt'],
    })),
    postTranscript: jest.fn(),
    postBillingTick: jest.fn(),
    postRecordingThread: jest.fn(async () => {}),
    postParticipants: jest.fn(async () => {}),
  } as never
}

let dir: string
let store: FileSettingsStore

async function start(overrides: Partial<SessionRunnerParams> = {}): Promise<SessionRunner> {
  const client = fakeClient()
  const params: SessionRunnerParams = {
    recordingId: 'rec-1',
    client,
    rest: new DirectDiscordRest(client),
    guildId: GUILD,
    voiceChannelId: CHANNEL,
    textChannelId: 'tc-1',
    transcription: true,
    deepgramMode: 'disabled',
    deepgramKey: null,
    deepgramModel: 'nova-3',
    deepgramLanguage: 'en',
    chunkMinutes: 0,
    consentStorePath: join(dir, 'consent.json'),
    settingsStore: store,
    sink: {} as never,
    core: coreWithPolicyKeywords(),
    cfg: {
      coreServerUrl: 'http://core.invalid',
      coreServerToken: 'tok',
      installationId: 'inst-1',
      userId: 'user-1',
      size: 'small',
    },
    logger: silentLogger,
    ...overrides,
  }
  const controller = new SessionRunner(params)
  await controller.start()
  return controller
}

/** Keywords the RecordingSession was constructed with. */
function builtWith(): { keywords: string[]; keyterms: string[] } {
  const args = mockRecordingSession.mock.calls[0][0] as { keywords: string[]; keyterms: string[] }
  return { keywords: args.keywords, keyterms: args.keyterms }
}

beforeEach(async () => {
  jest.clearAllMocks()
  mockCreateThread.mockImplementation(async () => 'thread-123')
  dir = await mkdtemp(join(tmpdir(), 'disrecord-sc-settings-'))
  store = new FileSettingsStore({ path: join(dir, 'worlds.json'), logger: silentLogger })
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('SessionRunner — the container’s own settings', () => {
  it('nothing configured means NO boosts — legacy policy keywords are ignored (step 8)', async () => {
    await start()
    // The fake policy serves ['policy-kw']/['policy-kt']; consuming either
    // would rebuild a round-trip that is cut on purpose.
    expect(builtWith().keywords).toBeUndefined()
    expect(builtWith().keyterms).toBeUndefined()
  })

  it('the channel’s keywords reach the session', async () => {
    await store.setScene(GUILD, CHANNEL, { keywords: ['Keawe', 'Mumbley'] })
    await start()
    expect(builtWith().keywords).toEqual(['Keawe', 'Mumbley'])
    // keyterms unset on the scene: absent, not inherited from the policy.
    expect(builtWith().keyterms).toBeUndefined()
  })

  it('inherits world defaults for an unconfigured channel', async () => {
    await store.setWorldDefaults(GUILD, { keywords: ['world-kw'] })
    await start()
    expect(builtWith().keywords).toEqual(['world-kw'])
  })

  it('an EMPTY array survives as an explicit "no boosts"', async () => {
    await store.setScene(GUILD, CHANNEL, { keywords: [] })
    await start()
    // [] is a value, distinct from absent — the store must not drop it on the
    // way through `effective()`.
    expect(builtWith().keywords).toEqual([])
  })

  it('passes the operator’s threadNameTemplate to thread creation', async () => {
    await store.setScene(GUILD, CHANNEL, { threadNameTemplate: '{{voiceChannel}} log' })
    await start()
    expect(mockCreateThread.mock.calls[0][6]).toBe('{{voiceChannel}} log')
  })

  it('passes undefined when no template is configured', async () => {
    await start()
    expect(mockCreateThread.mock.calls[0][6]).toBeUndefined()
  })

  it('a settings failure never fails the recording', async () => {
    const broken = {
      effective: jest.fn(async () => {
        throw new Error('disk on fire')
      }),
    } as never
    await start({ settingsStore: broken })
    // The recording still boots; it just runs without boosts — there is no
    // policy-keyword fallback.
    expect(mockRecordingSession).toHaveBeenCalledTimes(1)
    expect(builtWith().keywords).toBeUndefined()
  })
})

describe('SessionRunner — the "channel settings resolved" line', () => {
  const info = (silentLogger as unknown as { info: jest.Mock }).info
  const resolvedLines = () =>
    info.mock.calls.filter(([, msg]) => msg === 'channel settings resolved').map(([fields]) => fields)

  it('counts what the channel set and logs none of the values (they hold player names)', async () => {
    await store.setScene(GUILD, CHANNEL, {
      keywords: ['Keawe', 'Mumbley'],
      keyterms: ['Tarrasque'],
      threadNameTemplate: '{{voiceChannel}} log',
    })
    await start()
    expect(resolvedLines()).toEqual([{ guildId: GUILD, keywords: 2, keyterms: 1, threadNameTemplate: true }])
  })

  it('logs zeros when the settings file does not exist', async () => {
    // beforeEach's store points into a fresh temp dir that nothing has written.
    await expect(readFile(join(dir, 'worlds.json'), 'utf-8')).rejects.toThrow()
    await start()
    expect(resolvedLines()).toEqual([{ guildId: GUILD, keywords: 0, keyterms: 0, threadNameTemplate: false }])
  })

  it('is logged before the voice join, so a start that fails there still says what it read', async () => {
    mockVoiceJoin.mockImplementationOnce(async () => {
      throw new Error('Voice connection never reached Ready')
    })
    await expect(start()).rejects.toThrow('never reached Ready')
    expect(resolvedLines()).toHaveLength(1)
    const lineAt = info.mock.invocationCallOrder[info.mock.calls.findIndex(([, msg]) => msg === 'channel settings resolved')]
    expect(lineAt).toBeLessThan(mockVoiceJoin.mock.invocationCallOrder[0])
  })
})

describe('SessionRunner.pushConsent — the control-API path', () => {
  it('persists a remembered decision all the way to disk', async () => {
    // ⚠️ This drives the WIRING, not the manager. A direct
    // ConsentManager.applyExternalDecision test passes even with
    // pushConsent reverted to poking applyConsent/applyDecline — which is
    // exactly the bug, and exactly the kind of green-for-the-wrong-reason
    // this repo keeps catching.
    const controller = await start({ cfg: undefined }) // self-host wires the store
    controller.pushConsent('400000000000000005', true, true)
    await new Promise((r) => setTimeout(r, 50))

    const doc = JSON.parse(await readFile(join(dir, 'consent.json'), 'utf-8'))
    expect(doc.channels[`${GUILD}/${CHANNEL}`]).toEqual({ '400000000000000005': 'opted-in' })
  })

  it('persists a decline even without remember', async () => {
    const controller = await start({ cfg: undefined })
    controller.pushConsent('400000000000000006', false)
    await new Promise((r) => setTimeout(r, 50))

    // Core's rule, mirrored: someone who said no is not asked again next week.
    const doc = JSON.parse(await readFile(join(dir, 'consent.json'), 'utf-8'))
    expect(doc.channels[`${GUILD}/${CHANNEL}`]).toEqual({ '400000000000000006': 'opted-out' })
  })

  it('a this-time-only consent writes nothing durable', async () => {
    const controller = await start({ cfg: undefined })
    controller.pushConsent('400000000000000007', true, false)
    await new Promise((r) => setTimeout(r, 50))

    await expect(readFile(join(dir, 'consent.json'), 'utf-8')).rejects.toThrow()
  })
})
