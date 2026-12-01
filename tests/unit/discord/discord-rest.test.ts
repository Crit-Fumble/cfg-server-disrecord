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
import { DiscordAPIError } from 'discord.js'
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
  it("asks the relay's channel.read and answers the channel's guild", async () => {
    const relay = jest.fn(async () => ({ status: 200, body: { id: 'c-1', guild_id: 'g-1', type: 0 } }))
    await expect(relayOf(relay).readChannel('c-1')).resolves.toEqual({ guildId: 'g-1' })
    expect(relay).toHaveBeenCalledWith('channel.read', { channelId: 'c-1' })
  })

  it('answers no guild for a channel that has none (a DM)', async () => {
    const relay = jest.fn(async () => ({ status: 200, body: { id: 'c-1', type: 1 } }))
    await expect(relayOf(relay).readChannel('c-1')).resolves.toEqual({ guildId: null })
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

  it("answers the fetched channel's guild", async () => {
    const fetch = jest.fn(async () => ({ id: 'c-1', guildId: 'g-1' }))
    await expect(direct(fetch).readChannel('c-1')).resolves.toEqual({ guildId: 'g-1' })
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

describe('createDiscordRest', () => {
  it('is the relay when core-server hosts the worker, discord.js otherwise', () => {
    const client = {} as never
    expect(createDiscordRest(client, { enabled: true } as CoreServerClient)).toBeInstanceOf(RelayDiscordRest)
    expect(createDiscordRest(client, { enabled: false } as CoreServerClient)).toBeInstanceOf(DirectDiscordRest)
  })
})
