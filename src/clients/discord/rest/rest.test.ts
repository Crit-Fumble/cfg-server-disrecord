/**
 * DiscordRest (rest.ts): the worker's Discord REST calls behind one
 * interface, through core-server's relay when hosted and through discord.js
 * when self-hosted. readChannel answers the same either way:
 *
 *   - a channel's guild, or null for a DM
 *   - null when it is gone or hidden (10003 / 50001), read from the relay's
 *     `body.code` or from discord.js's DiscordAPIError
 *   - any other Discord failure, and any refusal by the relay, is a DiscordRestError
 */
import { ChannelType, DiscordAPIError } from 'discord.js'
import { CoreServerClient } from '@/clients/core-server/core-server.js'
import { DiscordRelayError } from '@/clients/core-server/payloads.js'
import { createDiscordRest } from '@/clients/discord/rest/rest.js'
import { RelayDiscordRest } from '@/clients/discord/rest/relay.js'
import { DirectDiscordRest } from '@/clients/discord/rest/direct.js'
import { DiscordRestError } from '@/clients/discord/rest/errors.js'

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

  it('a channel the relay says is outside the recording is one outside its guild, not a failure', async () => {
    const relay = jest.fn(async () => {
      throw new DiscordRelayError('outside_recording', 403)
    })
    await expect(relayOf(relay).readChannel('c-1')).resolves.toEqual({ guildId: null, type: null })
  })

  it('any other refusal by the relay is a failure, a 403 too', async () => {
    const relay = jest.fn(async () => {
      throw new DiscordRelayError('installation_mismatch', 403)
    })
    await expect(relayOf(relay).readChannel('c-1')).rejects.toMatchObject({ status: 403, relayReason: 'installation_mismatch' })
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

  it("lists a channel's active thread names through threads.active", async () => {
    const relay = jest.fn(async (_op: string, _fields: Record<string, unknown>) => ({
      status: 200,
      body: { names: ['Table', 42, 'Table 2'] },
    }))
    await expect(relayOf(relay).activeThreadNames('c-1')).resolves.toEqual(['Table', 'Table 2'])
    expect(relay).toHaveBeenCalledWith('threads.active', { channelId: 'c-1' })
  })

  it('a listing Discord refused, or an answer without names, throws', async () => {
    const refused = jest.fn(async () => ({ status: 403, body: { code: 50001, message: 'Missing Access' } }))
    await expect(relayOf(refused).activeThreadNames('c-1')).rejects.toMatchObject({ status: 403, code: 50001 })
    const nameless = jest.fn(async () => ({ status: 200, body: {} }))
    await expect(relayOf(nameless).activeThreadNames('c-1')).rejects.toBeInstanceOf(DiscordRestError)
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

describe('RelayDiscordRest messages', () => {
  it('posts through message.post, with its buttons as components, and answers the message id', async () => {
    const relay = jest.fn(async (_op: string, _fields: Record<string, unknown>) => ({
      status: 200,
      body: { id: 'm-1' },
    }))
    const rest = relayOf(relay)
    const components = [{ type: 1, components: [] }]
    await expect(rest.postMessage('t-1', { content: 'hello', components })).resolves.toBe('m-1')
    expect(relay).toHaveBeenLastCalledWith('message.post', { channelId: 't-1', content: 'hello', components })
    await rest.postMessage('t-1', { content: 'hello' })
    expect(relay.mock.calls[1][1]).not.toHaveProperty('components')
  })

  it('throws when the answer carries no message id, and when Discord refuses the post', async () => {
    const empty = jest.fn(async () => ({ status: 200, body: {} }))
    await expect(relayOf(empty).postMessage('t-1', { content: 'x' })).rejects.toBeInstanceOf(DiscordRestError)
    const refused = jest.fn(async () => ({ status: 403, body: { code: 50013, message: 'Missing Permissions' } }))
    await expect(relayOf(refused).postMessage('t-1', { content: 'x' })).rejects.toMatchObject({
      status: 403,
      code: 50013,
    })
  })

  it('edits through message.edit, and a message Discord no longer has throws', async () => {
    const ok = jest.fn(async () => ({ status: 200, body: { id: 'm-1' } }))
    await relayOf(ok).editMessage('t-1', 'm-1', { content: 'new', components: [] })
    expect(ok).toHaveBeenCalledWith('message.edit', { channelId: 't-1', messageId: 'm-1', content: 'new', components: [] })
    const gone = jest.fn(async () => ({ status: 404, body: { code: 10008, message: 'Unknown Message' } }))
    await expect(relayOf(gone).editMessage('t-1', 'm-1', { content: 'new' })).rejects.toMatchObject({
      status: 404,
      code: 10008,
    })
  })
})

describe('DirectDiscordRest messages', () => {
  it('posts with discord.js and answers the message id', async () => {
    const send = jest.fn(async () => ({ id: 'm-1' }))
    const fetch = jest.fn(async () => ({ isSendable: () => true, send }))
    const rest = new DirectDiscordRest({ channels: { fetch } } as never)
    await expect(rest.postMessage('t-1', { content: 'hello' })).resolves.toBe('m-1')
    expect(fetch).toHaveBeenCalledWith('t-1')
    expect(send).toHaveBeenCalledWith({ content: 'hello' })
  })

  it('posts its buttons as the message components', async () => {
    const send = jest.fn(async () => ({ id: 'm-1' }))
    const fetch = jest.fn(async () => ({ isSendable: () => true, send }))
    const components = [{ type: 1, components: [] }]
    await new DirectDiscordRest({ channels: { fetch } } as never).postMessage('t-1', { content: 'hello', components })
    expect(send).toHaveBeenCalledWith({ content: 'hello', components })
  })

  it('throws a DiscordRestError for a channel that is gone or cannot be posted to', async () => {
    const gone = new DirectDiscordRest({ channels: { fetch: jest.fn(async () => null) } } as never)
    await expect(gone.postMessage('t-1', { content: 'x' })).rejects.toMatchObject({ status: 404, code: 10003 })
    const mute = new DirectDiscordRest({ channels: { fetch: jest.fn(async () => ({ isSendable: () => false })) } } as never)
    await expect(mute.postMessage('t-1', { content: 'x' })).rejects.toBeInstanceOf(DiscordRestError)
  })

  it('edits the fetched message with the new content and components', async () => {
    const edit = jest.fn(async () => undefined)
    const messages = { fetch: jest.fn(async () => ({ editable: true, edit })) }
    const fetch = jest.fn(async () => ({ isTextBased: () => true, messages }))
    await new DirectDiscordRest({ channels: { fetch } } as never).editMessage('t-1', 'm-1', {
      content: 'new',
      components: [],
    })
    expect(messages.fetch).toHaveBeenCalledWith('m-1')
    expect(edit).toHaveBeenCalledWith({ content: 'new', components: [] })
  })

  it('throws a DiscordRestError for a message that is gone or not the bot’s to edit', async () => {
    const edit = jest.fn()
    const rest = (message: unknown) =>
      new DirectDiscordRest({
        channels: {
          fetch: jest.fn(async () => ({ isTextBased: () => true, messages: { fetch: jest.fn(async () => message) } })),
        },
      } as never)
    await expect(rest(null).editMessage('t-1', 'm-1', { content: 'x' })).rejects.toMatchObject({ status: 404, code: 10008 })
    await expect(rest({ editable: false, edit }).editMessage('t-1', 'm-1', { content: 'x' })).rejects.toBeInstanceOf(
      DiscordRestError,
    )
    expect(edit).not.toHaveBeenCalled()
  })
})

describe('RelayDiscordRest speaker reads', () => {
  it("asks member.read and answers the nickname first, then the global name, then the username", async () => {
    const answer = (body: unknown) => jest.fn(async () => ({ status: 200, body }))
    const relay = answer({ nick: 'Sir Mumbles', user: { global_name: 'Mumbley', username: 'mumbley_99' } })
    await expect(relayOf(relay).memberDisplayName('g-1', 'u-1')).resolves.toBe('Sir Mumbles')
    expect(relay).toHaveBeenCalledWith('member.read', { guildId: 'g-1', userId: 'u-1' })
    await expect(
      relayOf(answer({ nick: null, user: { global_name: 'Mumbley', username: 'mumbley_99' } })).memberDisplayName('g-1', 'u-1'),
    ).resolves.toBe('Mumbley')
    await expect(
      relayOf(answer({ nick: null, user: { global_name: null, username: 'mumbley_99' } })).memberDisplayName('g-1', 'u-1'),
    ).resolves.toBe('mumbley_99')
    await expect(
      relayOf(answer({ nick: '', user: { global_name: 'Mumbley', username: 'mumbley_99' } })).memberDisplayName('g-1', 'u-1'),
    ).resolves.toBe('Mumbley')
    await expect(relayOf(answer({ nick: null, user: {} })).memberDisplayName('g-1', 'u-1')).resolves.toBeNull()
  })

  it('a member Discord cannot find (10007) throws, with its code', async () => {
    const relay = jest.fn(async () => ({ status: 404, body: { code: 10007, message: 'Unknown Member' } }))
    await expect(relayOf(relay).memberDisplayName('g-1', 'u-1')).rejects.toMatchObject({ status: 404, code: 10007 })
  })

  it("asks user.read and answers the global name with a 128px PNG of the user's avatar", async () => {
    const relay = jest.fn(async () => ({
      status: 200,
      body: { id: '123', username: 'mumbley_99', global_name: 'Mumbley', avatar: 'abc123' },
    }))
    await expect(relayOf(relay).readUser('123')).resolves.toEqual({
      displayName: 'Mumbley',
      avatarUrl: 'https://cdn.discordapp.com/avatars/123/abc123.png?size=128',
    })
    expect(relay).toHaveBeenCalledWith('user.read', { userId: '123' })
  })

  it('falls back to the username, and to the default avatar picked from the id when none is set', async () => {
    const relay = jest.fn(async () => ({ status: 200, body: { username: 'mumbley_99', global_name: '', avatar: null } }))
    // the id's time bits: (9 * 2^22 >> 22) % 6 === 3
    await expect(relayOf(relay).readUser(String(9 * 2 ** 22))).resolves.toEqual({
      displayName: 'mumbley_99',
      avatarUrl: 'https://cdn.discordapp.com/embed/avatars/3.png',
    })
  })

  it('throws when the answer names no one', async () => {
    const relay = jest.fn(async () => ({ status: 200, body: { avatar: null } }))
    await expect(relayOf(relay).readUser('123')).rejects.toBeInstanceOf(DiscordRestError)
  })
})

describe('DirectDiscordRest speaker reads', () => {
  it("reads the guild member's display name, or null when discord.js has none", async () => {
    const members = { fetch: jest.fn(async () => ({ displayName: 'Sir Mumbles' })) }
    const guilds = { fetch: jest.fn(async () => ({ members })) }
    const direct = new DirectDiscordRest({ guilds } as never)
    await expect(direct.memberDisplayName('g-1', 'u-1')).resolves.toBe('Sir Mumbles')
    expect(guilds.fetch).toHaveBeenCalledWith('g-1')
    expect(members.fetch).toHaveBeenCalledWith('u-1')
    members.fetch.mockResolvedValueOnce({ displayName: '' })
    await expect(direct.memberDisplayName('g-1', 'u-1')).resolves.toBeNull()
  })

  it("reads the user's name and a 128px PNG avatar", async () => {
    const displayAvatarURL = jest.fn(() => 'https://cdn.example/a.png')
    const fetch = jest.fn(async () => ({ displayName: '', username: 'mumbley_99', displayAvatarURL }))
    await expect(new DirectDiscordRest({ users: { fetch } } as never).readUser('u-1')).resolves.toEqual({
      displayName: 'mumbley_99',
      avatarUrl: 'https://cdn.example/a.png',
    })
    expect(fetch).toHaveBeenCalledWith('u-1')
    expect(displayAvatarURL).toHaveBeenCalledWith({ size: 128, extension: 'png' })
  })
})

describe('createDiscordRest', () => {
  it('is the relay when core-server hosts the worker, discord.js otherwise', () => {
    const client = {} as never
    expect(createDiscordRest(client, { enabled: true } as CoreServerClient)).toBeInstanceOf(RelayDiscordRest)
    expect(createDiscordRest(client, { enabled: false } as CoreServerClient)).toBeInstanceOf(DirectDiscordRest)
  })
})
