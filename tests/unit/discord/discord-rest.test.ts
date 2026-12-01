/**
 * DiscordRest (discord-rest.ts): the worker's Discord REST calls behind one
 * interface, through core-server's relay when hosted and through discord.js
 * when self-hosted. readChannel answers the same either way:
 *
 *   - a channel's guild, or null for a DM
 *   - null when it is gone or hidden (10003 / 50001), read from the relay's
 *     `body.code` or from discord.js's DiscordAPIError
 *   - any other Discord failure, and any refusal by the relay, is a DiscordRestError
 */
import { ChannelType, DiscordAPIError } from 'discord.js'
import { CoreServerClient, DiscordRelayError } from '../../../src/phone-home/core-client.js'
import {
  createDiscordRest,
  DirectDiscordRest,
  DiscordRestError,
  RelayDiscordRest,
} from '../../../src/discord/discord-rest.js'

function relayOf(relayDiscord: jest.Mock) {
  return new RelayDiscordRest({ relayDiscord } as unknown as CoreServerClient)
}

describe('RelayDiscordRest.readChannel', () => {
  it("asks the relay's channel.read and answers the channel's guild and type", async () => {
    const relay = jest.fn(async () => ({ status: 200, body: { id: 'c-1', guild_id: 'g-1', type: 0 } }))
    await expect(relayOf(relay).readChannel('c-1')).resolves.toEqual({ guildId: 'g-1', type: 0 })
    expect(relay).toHaveBeenCalledWith('channel.read', { channelId: 'c-1' })
  })

  it('answers no guild for a channel that has none (a DM)', async () => {
    const relay = jest.fn(async () => ({ status: 200, body: { id: 'c-1', type: 1 } }))
    await expect(relayOf(relay).readChannel('c-1')).resolves.toEqual({ guildId: null, type: 1 })
  })

  it.each([
    [10003, 404],
    [50001, 403],
  ])('a channel Discord answers %d for is gone or hidden: null', async (code, status) => {
    const relay = jest.fn(async () => ({ status, body: { code, message: 'nope' } }))
    await expect(relayOf(relay).readChannel('c-1')).resolves.toBeNull()
  })

  it('any other Discord failure throws, with its status and code', async () => {
    const relay = jest.fn(async () => ({ status: 500, body: { code: 0, message: 'Internal' } }))
    const err = await relayOf(relay).readChannel('c-1').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DiscordRestError)
    expect(err).toMatchObject({ status: 500, code: 0 })
  })

  it("a refusal by the relay throws, with the relay's status and Retry-After", async () => {
    const relay = jest.fn(async () => {
      throw new DiscordRelayError('rate_limited', 429, 3)
    })
    const err = await relayOf(relay).readChannel('c-1').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DiscordRestError)
    expect(err).toMatchObject({ status: 429, code: null, retryAfterSec: 3 })
  })
})

describe('DirectDiscordRest.readChannel', () => {
  const direct = (fetch: jest.Mock) => new DirectDiscordRest({ channels: { fetch } } as never)

  it("answers the fetched channel's guild and type", async () => {
    const fetch = jest.fn(async () => ({ id: 'c-1', guildId: 'g-1', type: 0 }))
    await expect(direct(fetch).readChannel('c-1')).resolves.toEqual({ guildId: 'g-1', type: 0 })
  })

  it('is null when discord.js answers nothing, or 10003', async () => {
    await expect(direct(jest.fn(async () => null)).readChannel('c-1')).resolves.toBeNull()
    const gone = jest.fn(async () => {
      throw new DiscordAPIError({ code: 10003, message: 'Unknown Channel' }, 10003, 404, 'GET', 'u', {})
    })
    await expect(direct(gone).readChannel('c-1')).resolves.toBeNull()
  })

  it('rethrows any other failure', async () => {
    const boom = jest.fn(async () => {
      throw new Error('socket hang up')
    })
    await expect(direct(boom).readChannel('c-1')).rejects.toThrow('socket hang up')
  })
})

describe('RelayDiscordRest threads', () => {
  it('makes a private thread through thread.create, with invitable:false only when asked', async () => {
    const relay = jest.fn(async (_op: string, _fields: Record<string, unknown>) => ({
      status: 201,
      body: { id: 't-1', type: 12 },
    }))
    const rest = relayOf(relay)
    await expect(
      rest.createPrivateThread('c-1', { name: 'Table - Dec 1', autoArchiveDuration: 10080, invitable: false }),
    ).resolves.toEqual({ id: 't-1', type: 12 })
    expect(relay).toHaveBeenLastCalledWith('thread.create', {
      channelId: 'c-1',
      name: 'Table - Dec 1',
      type: ChannelType.PrivateThread,
      autoArchiveDuration: 10080,
      invitable: false,
    })
    await rest.createPrivateThread('c-1', { name: 'Table - Dec 1', autoArchiveDuration: 10080 })
    expect(relay.mock.calls[1][1]).not.toHaveProperty('invitable')
  })

  it("throws Discord's failure for a thread it refused (no permission)", async () => {
    const relay = jest.fn(async () => ({ status: 403, body: { code: 50013, message: 'Missing Permissions' } }))
    const err = await relayOf(relay)
      .createPrivateThread('c-1', { name: 'n', autoArchiveDuration: 60 })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DiscordRestError)
    expect(err).toMatchObject({ status: 403, code: 50013 })
  })

  it('throws when the answer carries no thread id', async () => {
    const relay = jest.fn(async () => ({ status: 201, body: {} }))
    await expect(relayOf(relay).createPrivateThread('c-1', { name: 'n', autoArchiveDuration: 60 })).rejects.toBeInstanceOf(
      DiscordRestError,
    )
  })

  it('adds a member through thread.member.add, and a refusal throws', async () => {
    const ok = jest.fn(async () => ({ status: 204, body: null }))
    await relayOf(ok).addThreadMember('t-1', 'u-1')
    expect(ok).toHaveBeenCalledWith('thread.member.add', { threadId: 't-1', userId: 'u-1' })
    const gone = jest.fn(async () => ({ status: 404, body: { code: 10013, message: 'Unknown User' } }))
    await expect(relayOf(gone).addThreadMember('t-1', 'u-1')).rejects.toMatchObject({ status: 404, code: 10013 })
  })

  it('cannot list active threads: null, and no call is made', async () => {
    const relay = jest.fn()
    await expect(relayOf(relay).activeThreadNames()).resolves.toBeNull()
    expect(relay).not.toHaveBeenCalled()
  })
})

describe('DirectDiscordRest threads', () => {
  function parentWith(threads: unknown) {
    const fetch = jest.fn(async () => ({ id: 'c-1', threads }))
    return { rest: new DirectDiscordRest({ channels: { fetch } } as never), fetch }
  }

  it('makes a private thread with discord.js, with invitable:false only when asked', async () => {
    const create = jest.fn(async (_options: Record<string, unknown>) => ({ id: 't-1', type: 12 }))
    const { rest } = parentWith({ create })
    await expect(
      rest.createPrivateThread('c-1', { name: 'n', autoArchiveDuration: 10080, invitable: false }),
    ).resolves.toEqual({ id: 't-1', type: 12 })
    expect(create).toHaveBeenLastCalledWith({
      name: 'n',
      autoArchiveDuration: 10080,
      type: ChannelType.PrivateThread,
      invitable: false,
    })
    await rest.createPrivateThread('c-1', { name: 'n', autoArchiveDuration: 10080 })
    expect(create.mock.calls[1][0]).not.toHaveProperty('invitable')
  })

  it('throws a DiscordRestError when the parent channel is gone', async () => {
    const rest = new DirectDiscordRest({ channels: { fetch: jest.fn(async () => null) } } as never)
    await expect(rest.createPrivateThread('c-1', { name: 'n', autoArchiveDuration: 60 })).rejects.toMatchObject({
      status: 404,
      code: 10003,
    })
  })

  it("adds a member through the thread's own members manager", async () => {
    const add = jest.fn(async () => undefined)
    const fetch = jest.fn(async () => ({ isThread: () => true, members: { add } }))
    await new DirectDiscordRest({ channels: { fetch } } as never).addThreadMember('t-1', 'u-1')
    expect(add).toHaveBeenCalledWith('u-1')
  })

  it('lists the names of the parent’s active threads', async () => {
    const fetchActive = jest.fn(async () => ({ threads: [{ name: 'Table' }, { name: 'Table 2' }] }))
    const { rest } = parentWith({ fetchActive })
    await expect(rest.activeThreadNames('c-1')).resolves.toEqual(['Table', 'Table 2'])
  })
})

describe('createDiscordRest', () => {
  it('is the relay when core-server hosts the worker, discord.js otherwise', () => {
    const client = {} as never
    expect(createDiscordRest(client, { enabled: true } as CoreServerClient)).toBeInstanceOf(RelayDiscordRest)
    expect(createDiscordRest(client, { enabled: false } as CoreServerClient)).toBeInstanceOf(DirectDiscordRest)
  })
})
