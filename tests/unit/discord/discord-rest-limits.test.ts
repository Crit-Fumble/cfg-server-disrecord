/**
 * RelayDiscordRest under a rate limit, and the reads it keeps. The relay allows a recording so many calls a minute, and
 * captions are edited several times a second: a limited call waits and is sent once more, and the same channel, member
 * or user is not asked for on every caption.
 */
import { DiscordRelayError, type CoreServerClient } from '../../../src/phone-home/core-client.js'
import { DirectDiscordRest, RelayDiscordRest } from '../../../src/discord/discord-rest.js'

const relayOf = (relayDiscord: jest.Mock) => new RelayDiscordRest({ relayDiscord } as unknown as CoreServerClient)
const limitedBy = (seconds: number | null) => () => Promise.reject(new DiscordRelayError('rate_limited', 429, seconds))
const sent = () => Promise.resolve({ status: 200, body: { id: 'm-1' } })

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

describe('a rate limit', () => {
  it("waits out the relay's Retry-After and sends the call once more", async () => {
    const relay = jest.fn().mockImplementationOnce(limitedBy(3)).mockImplementation(sent)
    const rest = relayOf(relay)
    const posted = rest.postMessage('c-1', { content: 'hi' })
    await jest.advanceTimersByTimeAsync(2_900)
    expect(relay).toHaveBeenCalledTimes(1)
    expect(rest.limited).toBe(true)
    await jest.advanceTimersByTimeAsync(200)
    await expect(posted).resolves.toBe('m-1')
    expect(relay).toHaveBeenCalledTimes(2)
    expect(rest.limited).toBe(false)
  })

  it("waits out Discord's own limit, which the relay passes back as Discord's answer", async () => {
    const relay = jest
      .fn()
      .mockResolvedValueOnce({ status: 429, body: { message: 'You are being rate limited.', retry_after: 1.5, global: false } })
      .mockImplementation(sent)
    const posted = relayOf(relay).postMessage('c-1', { content: 'hi' })
    await jest.advanceTimersByTimeAsync(1_500)
    await expect(posted).resolves.toBe('m-1')
  })

  it('fails when the second try is limited too', async () => {
    const relay = jest.fn().mockImplementation(limitedBy(1))
    const posted = relayOf(relay).postMessage('c-1', { content: 'hi' }).catch((e: unknown) => e)
    await jest.advanceTimersByTimeAsync(5_000)
    expect(await posted).toMatchObject({ status: 429, retryAfterSec: 1 })
    expect(relay).toHaveBeenCalledTimes(2)
  })

  it('fails at once when there is no wait to honor, or it is over a minute', async () => {
    const none = jest.fn().mockImplementation(limitedBy(null))
    await expect(relayOf(none).postMessage('c-1', { content: 'hi' })).rejects.toMatchObject({ status: 429 })
    expect(none).toHaveBeenCalledTimes(1)
    const long = jest.fn().mockImplementation(limitedBy(61))
    const rest = relayOf(long)
    await expect(rest.postMessage('c-1', { content: 'hi' })).rejects.toMatchObject({ retryAfterSec: 61 })
    expect(long).toHaveBeenCalledTimes(1)
    expect(rest.limited).toBe(true)
  })

  it('never sends again after any other failure: the call may have been carried out', async () => {
    const relay = jest.fn(async () => {
      throw new DiscordRelayError('unreachable', null)
    })
    await expect(relayOf(relay).postMessage('c-1', { content: 'hi' })).rejects.toMatchObject({ status: null })
    expect(relay).toHaveBeenCalledTimes(1)
  })

  it('is discord.js’s own to keep on the direct path', () => {
    expect(new DirectDiscordRest({} as never).limited).toBe(false)
  })
})

describe('the reads it keeps', () => {
  const user = { status: 200, body: { id: 'u-1', username: 'ada', avatar: null } }

  it('asks for a user once while captions keep reading them, and again after five minutes', async () => {
    const relay = jest.fn(async () => user)
    const rest = relayOf(relay)
    await Promise.all([rest.readUser('u-1'), rest.readUser('u-1')])
    await rest.readUser('u-1')
    expect(relay).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(5 * 60_000)
    await rest.readUser('u-1')
    expect(relay).toHaveBeenCalledTimes(2)
  })

  it('keeps each user, member and channel apart', async () => {
    const relay = jest.fn(async (op: string) =>
      op === 'user.read' ? user : op === 'member.read' ? { status: 200, body: { nick: 'A' } } : { status: 200, body: { guild_id: 'g', type: 0 } },
    )
    const rest = relayOf(relay)
    await rest.readUser('1')
    await rest.readUser('2')
    await rest.memberDisplayName('g', '1')
    await rest.memberDisplayName('g', '2')
    await rest.readChannel('1')
    await rest.readChannel('2')
    await rest.memberDisplayName('g', '1')
    await rest.readChannel('1')
    expect(relay).toHaveBeenCalledTimes(6)
  })

  it('keeps no failed read, and no empty one', async () => {
    const relay = jest
      .fn()
      .mockRejectedValueOnce(new DiscordRelayError('unreachable', null))
      .mockResolvedValueOnce({ status: 404, body: { code: 10003 } })
      .mockResolvedValue({ status: 200, body: { guild_id: 'g', type: 0 } })
    const rest = relayOf(relay)
    await expect(rest.readChannel('c')).rejects.toMatchObject({ status: null })
    await expect(rest.readChannel('c')).resolves.toBeNull()
    await expect(rest.readChannel('c')).resolves.toEqual({ guildId: 'g', type: 0 })
  })
})

describe('messageHasButtons', () => {
  it.each([
    [[{ type: 1 }], true],
    [[], false],
  ])('reads the message through the relay: components %j → %s', async (components, expected) => {
    const relay = jest.fn(async () => ({ status: 200, body: { id: 'm-1', components } }))
    await expect(relayOf(relay).messageHasButtons('c-1', 'm-1')).resolves.toBe(expected)
    expect(relay).toHaveBeenCalledWith('message.read', { channelId: 'c-1', messageId: 'm-1' })
  })

  it('throws when the message is gone', async () => {
    const relay = jest.fn(async () => ({ status: 404, body: { code: 10008, message: 'Unknown Message' } }))
    await expect(relayOf(relay).messageHasButtons('c-1', 'm-1')).rejects.toMatchObject({ code: 10008 })
  })
})
