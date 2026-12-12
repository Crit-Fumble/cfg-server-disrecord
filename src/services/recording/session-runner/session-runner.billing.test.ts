/**
 * Unit tests for SessionRunner's billing ticks: what the transcription tick
 * reports, and the graceful stop when the member runs out of Crit-Coin.
 *
 * Contract under test:
 *   - the `transcription` tick carries the seconds of audio sent to Deepgram
 *     for each speaker, once, and only when a transcript has arrived.
 *   - the billing clock's postTicks AWAITS the `server_uptime` tick; a 402
 *     (insufficientCoins:true) triggers the out-of-Crit-Coin stop.
 *   - the `transcription` tick is fire-and-forget and NEVER drives
 *     the stop (only the unified server-uptime axis is the dunning signal).
 *   - the out-of-Crit-Coin stop is guarded by a once-flag: exactly ONE
 *     "out of Crit-Coin" channel message and exactly ONE stop(), even though
 *     stop()'s own final tick would 402 again.
 *   - a 500 / network error is a best-effort no-op: NO message, NO stop
 *     (a flaky meter must never tear down an in-progress recording).
 *
 * Collaborators are mocked at the module boundary so the test exercises only
 * the runner's billing→stop orchestration.
 */

/** What each call of the session's takeSentAudio answers; nothing more was sent after that. */
const mockSentAudio: SentAudio[] = []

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
  // Honest to the cs#352 signature: postRecording resolves a boolean.
  // `undefined` here would silently exercise deliver()'s no-report path —
  // the deliver-time report-back is covered in session-runner.deliver.test.ts.
  postRecording: jest.fn(async () => true),
  tempDirOf: jest.fn(() => '/tmp'),
}))

import { tmpdir } from 'node:os'
import { testSettingsStore } from '@tests/helpers/settings.js'
import { join } from 'node:path'
import { SessionRunner } from '@/services/recording/session-runner/session-runner.js'
import { type SessionRunnerParams } from '@/services/recording/session-runner/params.js'
import type { SentAudio } from '@/services/recording/recording-session/recording-session.js'
import type { TranscriptFinalEvent } from '@/types/captions.js'
import type { BillingTickPayload } from '@/clients/core-server/payloads.js'
import type { CfgHostedConfig } from '@/config/standalone.js'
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

/** A Discord client stub — channels.fetch returns a sendable channel. */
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

/** A phone-home core client whose postBillingTick result we control per-test. */
function makeCore(insufficientByType: Partial<Record<'server_uptime' | 'transcription', boolean>>) {
  const postBillingTick = jest.fn(async (payload: BillingTickPayload) => ({
    insufficientCoins: insufficientByType[payload.resourceType] ?? false,
  }))
  return {
    fetchSessionPolicy: jest.fn(async () => ({ consentedUserIds: [], speakerNames: {} })),
    postTranscript: jest.fn(),
    postBillingTick,
  }
}

// The real shape makeCore returns — kept so assertions can still read
// `core.postBillingTick`. The cast to the params type happens in baseParams,
// at the ONE place the production signature actually demands it.
type FakeCore = ReturnType<typeof makeCore>

function baseParams(core: FakeCore, cfg: CfgHostedConfig | undefined): SessionRunnerParams {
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
    core: core as never,
    logger: silentLogger,
  }
}

/** A runner whose capture has its session, as after start(), so a tick can ask what was sent. */
function listening(core: FakeCore): SessionRunner {
  const runner = new SessionRunner(baseParams(core, HOSTED))
  priv(runner).capture = { takeSentAudio: () => mockSentAudio.shift() ?? { speakers: [], keyterms: false } }
  return runner
}

/** Reach into the runner's private surface for the unit-level drive. */
type Privates = {
  billing: {
    postTicks(minutes: number, final: boolean): Promise<void>
    insufficientStopFired: boolean
    transcriptionBilled: boolean
    transcriptionDelivered: boolean
  }
  capture: { takeSentAudio(): SentAudio }
  onTranscript(event: TranscriptFinalEvent): void
  captionThread: { postBotMessage(content: string): Promise<string | null> }
  thread: { threadId: string | null }
}
function priv(c: SessionRunner): Privates {
  return c as unknown as Privates
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSentAudio.length = 0
})

const spoken: TranscriptFinalEvent = {
  speakerId: 'u1',
  speakerName: 'One',
  transcript: 'I open the door',
  isRedacted: false,
  startSec: 0,
  endSec: 2,
  words: [],
}

describe('SessionRunner — the transcription tick', () => {
  const transcriptionTicks = (core: FakeCore) =>
    core.postBillingTick.mock.calls.map(([payload]) => payload).filter((p) => p.resourceType === 'transcription')

  it("reports each speaker's seconds of audio sent, and not the recording's minutes", async () => {
    const core = makeCore({})
    const runner = listening(core)
    priv(runner).billing.transcriptionBilled = true
    priv(runner).onTranscript(spoken)
    const speakers = [
      { speakerId: 'u1', seconds: 90 },
      { speakerId: 'u2', seconds: 30 },
    ]
    mockSentAudio.push({ speakers, keyterms: true })

    await priv(runner).billing.postTicks(15, false)

    expect(transcriptionTicks(core)).toEqual([
      { resourceType: 'transcription', minutes: 2, speakers, keyterms: true, label: 'Live Transcription: 2.0 min of speech' },
    ])
    expect(core.postBillingTick).toHaveBeenCalledWith(expect.objectContaining({ resourceType: 'server_uptime', minutes: 15 }))
  })

  it('posts no transcription tick for a stretch in which nobody spoke', async () => {
    const core = makeCore({})
    const runner = listening(core)
    priv(runner).billing.transcriptionBilled = true
    priv(runner).onTranscript(spoken)

    await priv(runner).billing.postTicks(15, false)

    expect(transcriptionTicks(core)).toEqual([])
    expect(core.postBillingTick).toHaveBeenCalledTimes(1)
  })

  it('holds what was sent until a transcript arrives, and a [redacted] placeholder is not one', async () => {
    const core = makeCore({})
    const runner = listening(core)
    priv(runner).billing.transcriptionBilled = true
    mockSentAudio.push({ speakers: [{ speakerId: 'u1', seconds: 60 }], keyterms: false })

    priv(runner).onTranscript({ ...spoken, speakerId: 'u9', transcript: '[redacted]', isRedacted: true })
    await priv(runner).billing.postTicks(15, false)
    expect(transcriptionTicks(core)).toEqual([])
    // The seconds are still there to report.
    expect(mockSentAudio).toHaveLength(1)

    priv(runner).onTranscript(spoken)
    await priv(runner).billing.postTicks(15, false)
    expect(transcriptionTicks(core)).toEqual([expect.objectContaining({ minutes: 1 })])
  })
})

describe('SessionRunner — insufficient-Crit-Coin graceful stop', () => {
  it('402 on server_uptime → exactly one stop() + exactly one channel message', async () => {
    const core = makeCore({ server_uptime: true })
    const controller = new SessionRunner(baseParams(core, HOSTED))
    // Wire a thread so the user-facing message has somewhere to land.
    priv(controller).thread.threadId = 'thread-123'
    const stopSpy = jest.spyOn(controller, 'stop').mockResolvedValue(undefined)
    const postBotSpy = jest.spyOn(priv(controller).captionThread, 'postBotMessage')

    await priv(controller).billing.postTicks(15, false)

    expect(stopSpy).toHaveBeenCalledTimes(1)
    expect(postBotSpy).toHaveBeenCalledTimes(1)
    expect(postBotSpy).toHaveBeenCalledWith('Out of Crit-Coin — recording ended.')
    expect(priv(controller).billing.insufficientStopFired).toBe(true)
  })

  it('the once-flag prevents a double-fire across two 402 ticks', async () => {
    const core = makeCore({ server_uptime: true })
    const controller = new SessionRunner(baseParams(core, HOSTED))
    priv(controller).thread.threadId = 'thread-123'
    const stopSpy = jest.spyOn(controller, 'stop').mockResolvedValue(undefined)
    const postBotSpy = jest.spyOn(priv(controller).captionThread, 'postBotMessage')

    // First 402: the periodic tick. Second 402: e.g. the in-flight stop's
    // own final tick. The once-flag must collapse these to a single stop +
    // single message.
    await priv(controller).billing.postTicks(15, false)
    await priv(controller).billing.postTicks(1, true)

    expect(stopSpy).toHaveBeenCalledTimes(1)
    expect(postBotSpy).toHaveBeenCalledTimes(1)
  })

  it('a 500/transient (insufficientCoins:false) does NOT stop and does NOT message', async () => {
    const core = makeCore({}) // every tick resolves insufficientCoins:false
    const controller = new SessionRunner(baseParams(core, HOSTED))
    priv(controller).thread.threadId = 'thread-123'
    const stopSpy = jest.spyOn(controller, 'stop').mockResolvedValue(undefined)
    const postBotSpy = jest.spyOn(priv(controller).captionThread, 'postBotMessage')

    await priv(controller).billing.postTicks(15, false)

    expect(stopSpy).not.toHaveBeenCalled()
    expect(postBotSpy).not.toHaveBeenCalled()
    expect(priv(controller).billing.insufficientStopFired).toBe(false)
  })

  it('a transcription-tick shortfall NEVER stops — only server_uptime is the signal', async () => {
    // Make transcription billed, delivered and sent so the tick actually
    // fires, and make ONLY the transcription tick report 402.
    const core = makeCore({ transcription: true, server_uptime: false })
    const controller = listening(core)
    mockSentAudio.push({ speakers: [{ speakerId: 'u1', seconds: 60 }], keyterms: false })
    priv(controller).thread.threadId = 'thread-123'
    priv(controller).billing.transcriptionBilled = true
    priv(controller).billing.transcriptionDelivered = true
    const stopSpy = jest.spyOn(controller, 'stop').mockResolvedValue(undefined)
    const postBotSpy = jest.spyOn(priv(controller).captionThread, 'postBotMessage')

    await priv(controller).billing.postTicks(15, false)

    // The transcription tick was posted, but a transcription 402 is ignored —
    // the user keeps the recording they paid server-uptime for.
    expect(core.postBillingTick).toHaveBeenCalledWith(
      expect.objectContaining({ resourceType: 'transcription' }),
    )
    expect(stopSpy).not.toHaveBeenCalled()
    expect(postBotSpy).not.toHaveBeenCalled()
  })

  it('self-host (no cfg) never bills and never stops', async () => {
    const core = makeCore({ server_uptime: true })
    const controller = new SessionRunner(baseParams(core, undefined))
    const stopSpy = jest.spyOn(controller, 'stop').mockResolvedValue(undefined)

    await priv(controller).billing.postTicks(15, false)

    expect(core.postBillingTick).not.toHaveBeenCalled()
    expect(stopSpy).not.toHaveBeenCalled()
  })
})

/**
 * #141: a `transcription` tick whose POST fails (a network error or a 5xx) must
 * hand its seconds to the next tick, so the platform still gets paid for the
 * speech it did transcribe. A 402 is the one failure that is NOT retried: it
 * neither stops the recording nor re-bills.
 */
describe('SessionRunner — a failed transcription tick gives its seconds back (#141)', () => {
  /** A core whose `transcription` ticks follow `outcomes`; the last one repeats. */
  function scriptedCore(outcomes: Array<{ insufficientCoins?: boolean; delivered?: boolean }>) {
    let call = 0
    const postBillingTick = jest.fn(async (payload: BillingTickPayload) => {
      if (payload.resourceType !== 'transcription') return { insufficientCoins: false, delivered: true }
      const outcome = outcomes[Math.min(call++, outcomes.length - 1)] ?? { delivered: true }
      return {
        insufficientCoins: outcome.insufficientCoins ?? false,
        delivered: outcome.delivered ?? true,
      }
    })
    return {
      fetchSessionPolicy: jest.fn(async () => ({ consentedUserIds: [], speakerNames: {} })),
      postTranscript: jest.fn(),
      postBillingTick,
    }
  }

  /** A listening runner whose transcription ticks are billed and unblocked. */
  function billingRunner(core: ReturnType<typeof scriptedCore>): SessionRunner {
    const runner = listening(core as never)
    const billing = priv(runner).billing as unknown as {
      transcriptionBilled: boolean
      transcriptionDelivered: boolean
    }
    billing.transcriptionBilled = true
    billing.transcriptionDelivered = true
    return runner
  }

  const transcriptionTicks = (core: ReturnType<typeof scriptedCore>) =>
    core.postBillingTick.mock.calls.map(([payload]) => payload).filter((p) => p.resourceType === 'transcription')

  it("bills a failed tick's seconds on the next tick", async () => {
    const core = scriptedCore([{ delivered: false }, { delivered: true }])
    const runner = billingRunner(core)

    mockSentAudio.push({ speakers: [{ speakerId: 'u1', seconds: 60 }], keyterms: false })
    await priv(runner).billing.postTicks(15, false)
    expect(transcriptionTicks(core)).toEqual([expect.objectContaining({ minutes: 1 })])

    // The retry carries the failed tick's 60 s plus the 30 s sent since.
    mockSentAudio.push({ speakers: [{ speakerId: 'u1', seconds: 30 }], keyterms: false })
    await priv(runner).billing.postTicks(15, false)
    expect(transcriptionTicks(core)).toEqual([
      expect.objectContaining({ minutes: 1 }),
      expect.objectContaining({ minutes: 1.5 }),
    ])
  })

  it('holds the seconds across repeated failures and bills them once', async () => {
    const core = scriptedCore([{ delivered: false }, { delivered: false }, { delivered: true }])
    const runner = billingRunner(core)

    mockSentAudio.push({ speakers: [{ speakerId: 'u1', seconds: 60 }], keyterms: false })
    await priv(runner).billing.postTicks(15, false)
    mockSentAudio.push({ speakers: [{ speakerId: 'u1', seconds: 60 }], keyterms: false })
    await priv(runner).billing.postTicks(15, false)
    mockSentAudio.push({ speakers: [{ speakerId: 'u1', seconds: 60 }], keyterms: false })
    await priv(runner).billing.postTicks(15, false)

    expect(transcriptionTicks(core).map((t) => t.minutes)).toEqual([1, 2, 3])
  })

  it('drops the seconds of a 402 tick, never re-bills them, and never stops', async () => {
    const core = scriptedCore([{ insufficientCoins: true }])
    const runner = billingRunner(core)
    const stopSpy = jest.spyOn(runner, 'stop').mockResolvedValue(undefined)

    mockSentAudio.push({ speakers: [{ speakerId: 'u1', seconds: 60 }], keyterms: false })
    await priv(runner).billing.postTicks(15, false)
    mockSentAudio.push({ speakers: [{ speakerId: 'u1', seconds: 30 }], keyterms: false })
    await priv(runner).billing.postTicks(15, false)

    expect(transcriptionTicks(core).map((t) => t.minutes)).toEqual([1, 0.5])
    expect(stopSpy).not.toHaveBeenCalled()
  })
})
