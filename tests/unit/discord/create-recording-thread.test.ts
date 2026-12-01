/**
 * createRecordingThread (thread-poster.ts) makes the recording's private
 * thread through DiscordRest, so it works the same hosted (relayed) and
 * self-hosted (discord.js):
 *
 *   - the parent must be a standard text channel, else nothing is made
 *   - the name is de-duplicated against the parent's active threads when the
 *     path can list them, and plain when it cannot
 *   - invitable:false is tried first, then a plain private thread; there is
 *     no public fallback, and a double failure is null
 *   - every voice member is added; one failed add does not fail the others
 */
import { ChannelType } from 'discord.js'
import { createRecordingThread } from '../../../src/discord/thread-poster.js'
import type { DiscordRest } from '../../../src/discord/discord-rest.js'

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as never

function restWith(overrides: Partial<DiscordRest> = {}) {
  const rest = {
    readChannel: jest.fn(async () => ({ guildId: 'g-1', type: ChannelType.GuildText })),
    activeThreadNames: jest.fn(async () => [] as string[] | null),
    createPrivateThread: jest.fn(async () => ({ id: 't-1', type: ChannelType.PrivateThread })),
    addThreadMember: jest.fn(async () => undefined),
    ...overrides,
  }
  return rest as typeof rest & DiscordRest
}

const make = (rest: DiscordRest, members: string[] = [], template?: string) =>
  createRecordingThread(rest, 'tc-1', 'Table', true, members, logger, template)

beforeEach(() => jest.clearAllMocks())

describe('createRecordingThread', () => {
  it('makes a private thread under the text channel and answers its id', async () => {
    const rest = restWith()
    await expect(make(rest)).resolves.toBe('t-1')
    expect(rest.createPrivateThread).toHaveBeenCalledTimes(1)
    expect(rest.createPrivateThread).toHaveBeenCalledWith(
      'tc-1',
      expect.objectContaining({ autoArchiveDuration: 10080, invitable: false }),
    )
  })

  it.each([
    ['a voice channel', ChannelType.GuildVoice],
    ['a DM', ChannelType.DM],
    ['no type at all', null],
  ])('makes nothing under %s', async (_label, type) => {
    const rest = restWith({ readChannel: jest.fn(async () => ({ guildId: 'g-1', type })) })
    await expect(make(rest)).resolves.toBeNull()
    expect(rest.createPrivateThread).not.toHaveBeenCalled()
  })

  it('makes nothing when the parent cannot be read', async () => {
    const rest = restWith({ readChannel: jest.fn(async () => null) })
    await expect(make(rest)).resolves.toBeNull()
    expect(rest.createPrivateThread).not.toHaveBeenCalled()
  })

  it('suffixes the name past the parent’s active threads of the same name', async () => {
    const rest = restWith({ activeThreadNames: jest.fn(async () => ['Fixed', 'Fixed 2']) })
    await make(rest, [], 'Fixed')
    expect(rest.createPrivateThread).toHaveBeenCalledWith('tc-1', expect.objectContaining({ name: 'Fixed 3' }))
  })

  it('uses the plain name when the path cannot list active threads, or listing fails', async () => {
    const cannot = restWith({ activeThreadNames: jest.fn(async () => null) })
    await make(cannot, [], 'Fixed')
    expect(cannot.createPrivateThread).toHaveBeenCalledWith('tc-1', expect.objectContaining({ name: 'Fixed' }))

    const fails = restWith({
      activeThreadNames: jest.fn(async () => {
        throw new Error('boom')
      }),
    })
    await expect(make(fails, [], 'Fixed')).resolves.toBe('t-1')
    expect(fails.createPrivateThread).toHaveBeenCalledWith('tc-1', expect.objectContaining({ name: 'Fixed' }))
  })

  it('retries without invitable:false when the first try fails, and never asks for a public thread', async () => {
    const createPrivateThread = jest
      .fn()
      .mockRejectedValueOnce(new Error('Missing Permissions'))
      .mockResolvedValueOnce({ id: 't-2', type: ChannelType.PrivateThread })
    const rest = restWith({ createPrivateThread })
    await expect(make(rest)).resolves.toBe('t-2')
    expect(createPrivateThread).toHaveBeenCalledTimes(2)
    expect(createPrivateThread.mock.calls[1][1]).not.toHaveProperty('invitable')
  })

  it('is null when both tries fail', async () => {
    const createPrivateThread = jest.fn(async () => {
      throw new Error('Missing Permissions')
    })
    await expect(make(restWith({ createPrivateThread }))).resolves.toBeNull()
    expect(createPrivateThread).toHaveBeenCalledTimes(2)
  })

  it('adds each distinct member to the new thread, and one failed add fails no other', async () => {
    const addThreadMember = jest.fn(async (_thread: string, user: string) => {
      if (user === 'u-bad') throw new Error('left the guild')
    })
    const rest = restWith({ addThreadMember })
    await expect(make(rest, ['u-1', 'u-bad', 'u-1', 'u-2', ''])).resolves.toBe('t-1')
    expect(addThreadMember.mock.calls.map((c) => c[1]).sort()).toEqual(['u-1', 'u-2', 'u-bad'])
    expect(addThreadMember.mock.calls.every((c) => c[0] === 't-1')).toBe(true)
  })
})
