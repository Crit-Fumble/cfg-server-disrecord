/**
 * SpeakerWebhookManager (speaker-webhook.ts): one webhook per speaker per recording in the parent text channel,
 * reached through DiscordRest so a hosted recording's calls go through the relay. A channel that cannot hold webhooks
 * (not a text channel, no permission, at the cap) answers null and the caller posts as the bot.
 */
import { type DiscordRest, type WebhookRef } from '@/clients/discord/rest/rest.js'
import { DiscordRestError } from '@/clients/discord/rest/errors.js'
import { SpeakerWebhookManager } from '@/services/discord/speaker-webhook.js'

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as never
const mine = (speaker: string): WebhookRef => ({ id: `w-${speaker}`, name: `cfg-resesh-rec-rec-1-${speaker}`, token: `t-${speaker}` })

function setup(existing: WebhookRef[] = [], channel: { guildId: string | null; type: number | null } | null = { guildId: 'g', type: 0 }) {
  const rest = {
    readChannel: jest.fn(async () => channel),
    listWebhooks: jest.fn(async () => existing),
    createWebhook: jest.fn(async (_c: string, name: string) => ({ id: 'w-new', name, token: 't-new' })),
    deleteWebhook: jest.fn(async () => undefined),
    executeWebhook: jest.fn(async () => 'm-1'),
    editWebhookMessage: jest.fn(async () => undefined),
  }
  const manager = new SpeakerWebhookManager(rest as unknown as DiscordRest, 'parent-1', 'rec-1', logger)
  return { rest, manager }
}

describe('SpeakerWebhookManager.getOrCreate', () => {
  it("makes the speaker's webhook in the parent channel when none exists", async () => {
    const { rest, manager } = setup()
    expect(await manager.getOrCreate('u1')).not.toBeNull()
    expect(rest.readChannel).toHaveBeenCalledWith('parent-1')
    expect(rest.createWebhook).toHaveBeenCalledWith('parent-1', 'cfg-resesh-rec-rec-1-u1', expect.stringContaining('rec-1'))
  })

  it('reuses this recording\'s webhook for the speaker, and makes none', async () => {
    const { rest, manager } = setup([mine('u1')])
    await manager.getOrCreate('u1')
    expect(rest.createWebhook).not.toHaveBeenCalled()
  })

  it('sends and edits through the webhook, as the speaker, into the thread', async () => {
    const { rest, manager } = setup([mine('u1')])
    const webhook = await manager.getOrCreate('u1')
    await expect(
      webhook!.send({ content: 'hello', username: 'Ada', avatarURL: 'https://cdn/a.png', threadId: 't-1' }),
    ).resolves.toEqual({ id: 'm-1' })
    expect(rest.executeWebhook).toHaveBeenCalledWith(mine('u1'), {
      content: 'hello',
      username: 'Ada',
      avatarUrl: 'https://cdn/a.png',
      threadId: 't-1',
    })
    await webhook!.editMessage('m-1', { content: 'new', threadId: 't-1' })
    expect(rest.editWebhookMessage).toHaveBeenCalledWith(mine('u1'), 'm-1', { content: 'new', threadId: 't-1' })
  })

  it('lists and makes the webhook once for a speaker, whatever the number of captions', async () => {
    const { rest, manager } = setup()
    await manager.getOrCreate('u1')
    await manager.getOrCreate('u1')
    expect(rest.listWebhooks).toHaveBeenCalledTimes(1)
    expect(rest.createWebhook).toHaveBeenCalledTimes(1)
  })

  it('answers null, and lists nothing, when the parent is not a text channel or cannot be read', async () => {
    const thread = setup([], { guildId: 'g', type: 11 })
    expect(await thread.manager.getOrCreate('u1')).toBeNull()
    expect(thread.rest.listWebhooks).not.toHaveBeenCalled()
    const gone = setup([], null)
    expect(await gone.manager.getOrCreate('u1')).toBeNull()
    expect(gone.rest.listWebhooks).not.toHaveBeenCalled()
  })

  it('answers null at the 15-webhook cap, without making one or asking again', async () => {
    const full = Array.from({ length: 15 }, (_, i) => ({ id: `f-${i}`, name: `other-${i}`, token: null }))
    const { rest, manager } = setup(full)
    expect(await manager.getOrCreate('u1')).toBeNull()
    expect(await manager.getOrCreate('u2')).toBeNull()
    expect(rest.createWebhook).not.toHaveBeenCalled()
    expect(rest.listWebhooks).toHaveBeenCalledTimes(1)
  })

  it('answers null, and gives up asking, when the listing is refused', async () => {
    const { rest, manager } = setup()
    rest.listWebhooks.mockRejectedValue(new DiscordRestError('Missing Permissions', 50013, 403))
    expect(await manager.getOrCreate('u1')).toBeNull()
    expect(await manager.getOrCreate('u2')).toBeNull()
    expect(rest.listWebhooks).toHaveBeenCalledTimes(1)
  })

  it('asks again after a failure that may pass: core-server restarting does not cost a session its webhooks', async () => {
    const { rest, manager } = setup()
    rest.listWebhooks.mockRejectedValueOnce(new DiscordRestError('unreachable', null, null))
    expect(await manager.getOrCreate('u1')).toBeNull()
    expect(await manager.getOrCreate('u1')).not.toBeNull()

    const other = setup()
    other.rest.readChannel.mockRejectedValueOnce(new DiscordRestError('discord_unavailable', null, 502))
    expect(await other.manager.getOrCreate('u1')).toBeNull()
    expect(await other.manager.getOrCreate('u1')).not.toBeNull()
  })

  it('a sweep that could not reach the channel at the start leaves the webhooks to be made later', async () => {
    const { rest, manager } = setup()
    rest.listWebhooks.mockRejectedValueOnce(new DiscordRestError('unreachable', null, null))
    await expect(manager.init()).resolves.toMatchObject({ unavailable: true })
    expect(await manager.getOrCreate('u1')).not.toBeNull()
  })

  it('answers null for the speaker when the webhook cannot be made', async () => {
    const { rest, manager } = setup()
    rest.createWebhook.mockRejectedValue(new Error('Maximum number of webhooks reached'))
    expect(await manager.getOrCreate('u1')).toBeNull()
  })
})

describe('SpeakerWebhookManager hygiene', () => {
  const stale: WebhookRef = { id: 'w-old', name: 'cfg-resesh-rec-rec-0-u9', token: 't' }
  const cic: WebhookRef = { id: 'w-cic', name: 'cfg-resesh-cic-x', token: 't' }
  const foreign: WebhookRef = { id: 'w-f', name: 'some other bot', token: null }

  it("sweeps only other recordings' webhooks, and counts the rest", async () => {
    const { rest, manager } = setup([mine('u1'), stale, cic, foreign])
    await expect(manager.sweepStale('manual')).resolves.toEqual({
      kept: 1,
      deleted: 1,
      otherReseshFeature: 1,
      foreign: 1,
      unavailable: false,
    })
    expect(rest.deleteWebhook).toHaveBeenCalledTimes(1)
    expect(rest.deleteWebhook).toHaveBeenCalledWith(stale, expect.stringContaining('manual'))
  })

  it('reports the sweep unavailable when the channel cannot hold webhooks', async () => {
    const { manager } = setup([], { guildId: 'g', type: 11 })
    await expect(manager.sweepStale()).resolves.toMatchObject({ unavailable: true, deleted: 0 })
  })

  it('audits each webhook by whose it is', async () => {
    const { manager } = setup([mine('u1'), stale, cic, foreign])
    expect((await manager.audit())!.map((e) => e.kind)).toEqual(['mine', 'recording-stale', 'resesh-other-feature', 'foreign'])
  })

  it('deletes the webhooks it made when the recording ends, and survives a failed delete', async () => {
    const { rest, manager } = setup()
    await manager.getOrCreate('u1')
    await manager.getOrCreate('u2')
    rest.deleteWebhook.mockRejectedValueOnce(new Error('gone'))
    await manager.cleanup()
    expect(rest.deleteWebhook).toHaveBeenCalledTimes(2)
    expect(rest.deleteWebhook).toHaveBeenCalledWith(expect.objectContaining({ id: 'w-new' }), expect.stringContaining('ended'))
  })
})
