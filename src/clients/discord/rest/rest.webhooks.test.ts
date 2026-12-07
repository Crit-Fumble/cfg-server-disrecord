/**
 * DiscordRest's webhook calls (rest.ts): the per-speaker caption webhooks, through core-server's relay when
 * hosted (webhooks.list, webhook.create, webhook.delete, webhook.execute, webhook.message.edit) and through discord.js
 * when self-hosted. A send goes out under the speaker's name and avatar, into the recording thread.
 */
import { CoreServerClient } from '@/clients/core-server/core-server.js'
import { RelayDiscordRest } from '@/clients/discord/rest/relay.js'
import { DirectDiscordRest } from '@/clients/discord/rest/direct.js'
import { DiscordRestError } from '@/clients/discord/rest/errors.js'

function relayOf(relayDiscord: jest.Mock) {
  return new RelayDiscordRest({ relayDiscord } as unknown as CoreServerClient)
}

const hook = { id: 'w-1', name: 'cfg-resesh-rec-r-u1', token: 'tok-1' }

describe('RelayDiscordRest webhooks', () => {
  it('lists the channel\'s webhooks through webhooks.list, with their tokens, and skips entries without an id', async () => {
    const relay = jest.fn(async (_op: string, _fields: Record<string, unknown>) => ({
      status: 200,
      body: [{ id: 'w-1', name: 'mine', token: 'tok-1' }, { id: 'w-2', name: 'theirs' }, { name: 'no id' }],
    }))
    await expect(relayOf(relay).listWebhooks('c-1')).resolves.toEqual([
      { id: 'w-1', name: 'mine', token: 'tok-1' },
      { id: 'w-2', name: 'theirs', token: null },
    ])
    expect(relay).toHaveBeenCalledWith('webhooks.list', { channelId: 'c-1' })
  })

  it('throws when the answer is not a list, and when Discord refuses the listing', async () => {
    const odd = jest.fn(async () => ({ status: 200, body: {} }))
    await expect(relayOf(odd).listWebhooks('c-1')).rejects.toBeInstanceOf(DiscordRestError)
    const refused = jest.fn(async () => ({ status: 403, body: { code: 50013, message: 'Missing Permissions' } }))
    await expect(relayOf(refused).listWebhooks('c-1')).rejects.toMatchObject({ status: 403, code: 50013 })
  })

  it('makes a webhook through webhook.create with a name only, and answers its id and token', async () => {
    const relay = jest.fn(async (_op: string, _fields: Record<string, unknown>) => ({
      status: 200,
      body: { id: 'w-9', token: 'tok-9' },
    }))
    await expect(relayOf(relay).createWebhook('c-1', 'cfg-resesh-rec-r-u1', 'why')).resolves.toEqual({
      id: 'w-9',
      name: 'cfg-resesh-rec-r-u1',
      token: 'tok-9',
    })
    expect(relay).toHaveBeenCalledWith('webhook.create', { channelId: 'c-1', name: 'cfg-resesh-rec-r-u1' })
  })

  it('throws when the made webhook has no id', async () => {
    const relay = jest.fn(async () => ({ status: 200, body: {} }))
    await expect(relayOf(relay).createWebhook('c-1', 'n', 'why')).rejects.toBeInstanceOf(DiscordRestError)
  })

  it('deletes through webhook.delete, with the reason', async () => {
    const relay = jest.fn(async (_op: string, _fields: Record<string, unknown>) => ({ status: 200, body: null }))
    await relayOf(relay).deleteWebhook(hook, 'recording ended')
    expect(relay).toHaveBeenCalledWith('webhook.delete', { webhookId: 'w-1', reason: 'recording ended' })
  })

  it("sends through webhook.execute as the speaker, into the thread, and answers the message's id", async () => {
    const relay = jest.fn(async (_op: string, _fields: Record<string, unknown>) => ({ status: 200, body: { id: 'm-1' } }))
    const message = { content: 'hello', username: 'Ada', avatarUrl: 'https://cdn/a.png', threadId: 't-1' }
    await expect(relayOf(relay).executeWebhook(hook, message)).resolves.toBe('m-1')
    expect(relay).toHaveBeenLastCalledWith('webhook.execute', {
      webhookId: 'w-1',
      webhookToken: 'tok-1',
      threadId: 't-1',
      content: 'hello',
      username: 'Ada',
      avatarUrl: 'https://cdn/a.png',
    })
    await relayOf(relay).executeWebhook(hook, { content: 'hello', username: 'Ada', threadId: 't-1' })
    expect(relay.mock.calls[1][1]).not.toHaveProperty('avatarUrl')
  })

  it('throws when a send answers no message id, and when Discord refuses it', async () => {
    const empty = jest.fn(async () => ({ status: 200, body: null }))
    const message = { content: 'x', username: 'Ada', threadId: 't-1' }
    await expect(relayOf(empty).executeWebhook(hook, message)).rejects.toBeInstanceOf(DiscordRestError)
    const gone = jest.fn(async () => ({ status: 404, body: { code: 10015, message: 'Unknown Webhook' } }))
    await expect(relayOf(gone).executeWebhook(hook, message)).rejects.toMatchObject({ status: 404, code: 10015 })
  })

  it('edits through webhook.message.edit, into the thread', async () => {
    const relay = jest.fn(async (_op: string, _fields: Record<string, unknown>) => ({ status: 200, body: { id: 'm-1' } }))
    await relayOf(relay).editWebhookMessage(hook, 'm-1', { content: 'new', threadId: 't-1' })
    expect(relay).toHaveBeenCalledWith('webhook.message.edit', {
      webhookId: 'w-1',
      webhookToken: 'tok-1',
      messageId: 'm-1',
      threadId: 't-1',
      content: 'new',
    })
  })
})

describe('DirectDiscordRest webhooks', () => {
  function direct() {
    const webhook = {
      id: 'w-1',
      name: 'cfg-resesh-rec-r-u1',
      token: 'tok-1',
      delete: jest.fn(async () => undefined),
      send: jest.fn(async () => ({ id: 'm-1' })),
      editMessage: jest.fn(async () => undefined),
    }
    const channel = {
      fetchWebhooks: jest.fn(async () => new Map([['w-1', webhook]])),
      createWebhook: jest.fn(async () => webhook),
    }
    const client = { channels: { fetch: jest.fn(async () => channel) }, fetchWebhook: jest.fn() }
    return { webhook, channel, client, rest: new DirectDiscordRest(client as never) }
  }

  it('lists and makes webhooks on the channel, as refs with their tokens', async () => {
    const { rest, channel } = direct()
    await expect(rest.listWebhooks('c-1')).resolves.toEqual([hook])
    await expect(rest.createWebhook('c-1', 'cfg-resesh-rec-r-u1', 'why')).resolves.toEqual(hook)
    expect(channel.createWebhook).toHaveBeenCalledWith({ name: 'cfg-resesh-rec-r-u1', reason: 'why' })
  })

  it('sends, edits and deletes through the webhook it listed, without fetching it again', async () => {
    const { rest, webhook, client } = direct()
    const [listed] = await rest.listWebhooks('c-1')
    await expect(
      rest.executeWebhook(listed, { content: 'hello', username: 'Ada', avatarUrl: 'https://cdn/a.png', threadId: 't-1' }),
    ).resolves.toBe('m-1')
    expect(webhook.send).toHaveBeenCalledWith({
      content: 'hello',
      username: 'Ada',
      avatarURL: 'https://cdn/a.png',
      threadId: 't-1',
    })
    await rest.editWebhookMessage(listed, 'm-1', { content: 'new', threadId: 't-1' })
    expect(webhook.editMessage).toHaveBeenCalledWith('m-1', { content: 'new', threadId: 't-1' })
    await rest.deleteWebhook(listed, 'done')
    expect(webhook.delete).toHaveBeenCalledWith('done')
    expect(client.fetchWebhook).not.toHaveBeenCalled()
  })

  it('forgets a webhook it deleted, so a later call fetches it again', async () => {
    const { rest, webhook, client } = direct()
    client.fetchWebhook.mockResolvedValue(webhook)
    const [listed] = await rest.listWebhooks('c-1')
    await rest.deleteWebhook(listed, 'done')
    await rest.deleteWebhook(listed, 'again')
    expect(client.fetchWebhook).toHaveBeenCalledWith('w-1', 'tok-1')
  })

  it('fetches a webhook it never listed by its id and token', async () => {
    const { rest, webhook, client } = direct()
    client.fetchWebhook.mockResolvedValue(webhook)
    await rest.deleteWebhook({ id: 'w-7', name: 'x', token: 'tok-7' }, 'done')
    expect(client.fetchWebhook).toHaveBeenCalledWith('w-7', 'tok-7')
    expect(webhook.delete).toHaveBeenCalledWith('done')
  })
})
