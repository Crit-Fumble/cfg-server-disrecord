/**
 * Captions keep the speaker's name and avatar from the first words (cfg-server-disrecord, 2026-11-18). The speaker
 * webhook manager exists before the session can hear anyone; a caption that still went out as the bot (no webhook
 * yet, or none allowed) is edited as the bot, never through a webhook made since, which Discord refuses as
 * "Unknown Message" on every interim.
 */

jest.mock('@/services/voice/voice-capture.js', () => ({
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

jest.mock('@/services/recording/recording-session.js', () => ({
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

const getOrCreate = jest.fn()
jest.mock('@/services/discord/speaker-webhook.js', () => ({
  SpeakerWebhookManager: jest.fn().mockImplementation(() => ({
    init: jest.fn(async () => undefined),
    cleanup: jest.fn(async () => undefined),
    getOrCreate: (...a: unknown[]) => getOrCreate(...a),
  })),
}))

jest.mock('@/services/discord/thread-poster.js', () => ({
  createRecordingThread: jest.fn(async () => 'thread-123'),
  postRecording: jest.fn(async () => undefined),
  tempDirOf: jest.fn(() => '/tmp'),
}))

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testSettingsStore } from '@tests/helpers/settings.js'
import { RecordingSession } from '@/services/recording/recording-session.js'
import { SpeakerWebhookManager } from '@/services/discord/speaker-webhook.js'
import { SessionRunner } from '@/services/recording/session-runner/session-runner.js'
import { type SessionRunnerParams } from '@/services/recording/session-runner/params.js'
import { DirectDiscordRest } from '@/clients/discord/rest/rest.js'

const silentLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as never

function baseParams(): SessionRunnerParams {
  const client = {
    on: jest.fn(),
    off: jest.fn(),
    user: { id: 'bot-self' },
    users: { fetch: jest.fn(async () => { throw new Error('no avatar in tests') }) },
    channels: {
      fetch: jest.fn(async () => ({
        isSendable: () => true,
        send: jest.fn(async () => ({ id: 'msg-1' })),
      })),
    },
  } as never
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
    cfg: undefined,
    core: {
      fetchSessionPolicy: jest.fn(async () => ({ consentedUserIds: [], speakerNames: {} })),
      postTranscript: jest.fn(),
      postBillingTick: jest.fn(async () => ({ insufficientCoins: false })),
      postRecordingThread: jest.fn(async () => undefined),
      postParticipants: jest.fn(async () => undefined),
    } as never,
    logger: silentLogger,
  }
}

interface Privates {
  postCaption(speakerId: string, speakerName: string, content: string): Promise<string | null>
  editCaption(speakerId: string, messageId: string, content: string): Promise<void>
  postBotMessage(content: string): Promise<string | null>
  resolveSpeakerName(userId: string): Promise<string>
  resolveSpeakerAvatar(speakerId: string): Promise<string | null>
  editBotMessage(messageId: string, content: string): Promise<void>
  threadId: string | null
}
const priv = (c: SessionRunner) => c as unknown as Privates

function speakerWebhook(id: string) {
  return { send: jest.fn(async () => ({ id })), editMessage: jest.fn(async () => undefined) }
}

async function started(): Promise<SessionRunner> {
  const controller = new SessionRunner(baseParams())
  await controller.start()
  priv(controller).threadId = 'thread-123'
  return controller
}

beforeEach(() => jest.clearAllMocks())
afterEach(() => jest.restoreAllMocks())

it('makes the speaker webhook manager before the session that hears speech', async () => {
  await started()
  const managerAt = (SpeakerWebhookManager as unknown as jest.Mock).mock.invocationCallOrder[0]
  const sessionAt = (RecordingSession as unknown as jest.Mock).mock.invocationCallOrder[0]
  expect(managerAt).toBeLessThan(sessionAt)
})

it("makes the speaker webhook manager over the session's rest, so a hosted recording's webhooks go through the relay", async () => {
  const params = baseParams()
  await new SessionRunner(params).start()
  expect(SpeakerWebhookManager).toHaveBeenCalledWith(params.rest, 'tc-1', 'rec-1', silentLogger)
})

it('edits a caption posted as the bot as the bot, even once the speaker has a webhook', async () => {
  const controller = await started()
  const webhook = speakerWebhook('wh-1')
  getOrCreate.mockResolvedValueOnce(null).mockResolvedValue(webhook)
  const postBot = jest.spyOn(priv(controller), 'postBotMessage').mockResolvedValue('bot-1')
  const editBot = jest.spyOn(priv(controller), 'editBotMessage').mockResolvedValue(undefined)

  expect(await priv(controller).postCaption('mumbley', 'Mumbley', 'Alright.')).toBe('bot-1')
  expect(postBot).toHaveBeenCalledWith('**Mumbley:** Alright.')
  await priv(controller).editCaption('mumbley', 'bot-1', 'Alright. We were')

  expect(editBot).toHaveBeenCalledWith('bot-1', 'Alright. We were')
  expect(webhook.editMessage).not.toHaveBeenCalled()
})

it('edits a caption posted through the speaker webhook through that webhook', async () => {
  const controller = await started()
  const webhook = speakerWebhook('wh-msg-1')
  getOrCreate.mockResolvedValue(webhook)
  const editBot = jest.spyOn(priv(controller), 'editBotMessage').mockResolvedValue(undefined)

  expect(await priv(controller).postCaption('mumbley', 'Mumbley', 'Alright.')).toBe('wh-msg-1')
  expect(webhook.send).toHaveBeenCalledWith(expect.objectContaining({ username: 'Mumbley', threadId: 'thread-123' }))
  await priv(controller).editCaption('mumbley', 'wh-msg-1', 'Alright. We were')

  expect(webhook.editMessage).toHaveBeenCalledWith('wh-msg-1', { content: 'Alright. We were', threadId: 'thread-123' })
  expect(editBot).not.toHaveBeenCalled()
})

it('posts and edits a caption as the bot through rest', async () => {
  const postMessage = jest.fn(async () => 'bot-9')
  const editMessage = jest.fn(async () => undefined)
  const controller = new SessionRunner({ ...baseParams(), rest: { postMessage, editMessage } as never })
  await controller.start()
  priv(controller).threadId = 'thread-123'

  expect(await priv(controller).postBotMessage('**Mumbley:** Alright.')).toBe('bot-9')
  expect(postMessage).toHaveBeenCalledWith('thread-123', { content: '**Mumbley:** Alright.' })
  await priv(controller).editBotMessage('bot-9', 'Alright. We were')
  expect(editMessage).toHaveBeenCalledWith('thread-123', 'bot-9', { content: 'Alright. We were' })
})

it('answers no message id when rest cannot post the caption, and a failed edit throws nothing', async () => {
  const postMessage = jest.fn(async () => {
    throw new Error('relay down')
  })
  const editMessage = jest.fn(async () => {
    throw new Error('relay down')
  })
  const controller = new SessionRunner({ ...baseParams(), rest: { postMessage, editMessage } as never })
  await controller.start()
  priv(controller).threadId = 'thread-123'

  expect(await priv(controller).postBotMessage('x')).toBeNull()
  await expect(priv(controller).editBotMessage('bot-9', 'y')).resolves.toBeUndefined()
})

it('names a speaker by their guild member, then their user, then their id, all through rest', async () => {
  const memberDisplayName = jest.fn(async () => 'Sir Mumbles')
  const readUser = jest.fn(async () => ({ displayName: 'Mumbley', avatarUrl: 'https://cdn.example/a.png' }))
  const controller = new SessionRunner({ ...baseParams(), rest: { memberDisplayName, readUser } as never })
  expect(await priv(controller).resolveSpeakerName('u-1')).toBe('Sir Mumbles')
  expect(memberDisplayName).toHaveBeenCalledWith('guild-1', 'u-1')

  memberDisplayName.mockRejectedValueOnce(new Error('left the guild'))
  expect(await priv(controller).resolveSpeakerName('u-1')).toBe('Mumbley')
  expect(readUser).toHaveBeenCalledWith('u-1')

  memberDisplayName.mockResolvedValueOnce(null as never)
  expect(await priv(controller).resolveSpeakerName('u-1')).toBe('Mumbley')

  memberDisplayName.mockRejectedValueOnce(new Error('left the guild'))
  readUser.mockRejectedValueOnce(new Error('relay down'))
  expect(await priv(controller).resolveSpeakerName('u-1')).toBe('u-1')
})

it("takes a speaker's webhook avatar from rest, and none when rest cannot read them", async () => {
  const readUser = jest.fn(async () => ({ displayName: 'Mumbley', avatarUrl: 'https://cdn.example/a.png' }))
  const controller = new SessionRunner({ ...baseParams(), rest: { readUser } as never })
  expect(await priv(controller).resolveSpeakerAvatar('u-1')).toBe('https://cdn.example/a.png')
  readUser.mockRejectedValueOnce(new Error('relay down'))
  expect(await priv(controller).resolveSpeakerAvatar('u-1')).toBeNull()
})
