/**
 * pinGatewayUrl: a container pointed at another server connects to that server's gateway, whatever its /gateway/bot
 * answer names.
 */

import { Routes } from 'discord.js'
import { pinGatewayUrl } from '@/clients/discord/gateway.js'

describe('pinGatewayUrl', () => {
  function fakeClient(answers: Record<string, unknown>) {
    const get = jest.fn(async (route: string) => answers[route])
    return { client: { rest: { get } } as never, get }
  }

  it('replaces only the url of the /gateway/bot answer', async () => {
    const limits = { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 }
    const { client } = fakeClient({
      [Routes.gatewayBot()]: { url: 'ws://localhost:11000/public', shards: 1, session_start_limit: limits },
    })
    pinGatewayUrl(client, 'ws://spacebar-gateway:3002')
    const answer = await (client as { rest: { get: (route: string) => Promise<unknown> } }).rest.get(Routes.gatewayBot())
    expect(answer).toEqual({ url: 'ws://spacebar-gateway:3002', shards: 1, session_start_limit: limits })
  })

  it('passes every other route through untouched, with its options', async () => {
    const channel = { id: '1', url: 'https://not-a-gateway.invalid' }
    const { client, get } = fakeClient({ [Routes.channel('1')]: channel })
    pinGatewayUrl(client, 'ws://spacebar-gateway:3002')
    const rest = (client as { rest: { get: (route: string, options?: unknown) => Promise<unknown> } }).rest
    expect(await rest.get(Routes.channel('1'), { auth: false })).toBe(channel)
    expect(get).toHaveBeenCalledWith(Routes.channel('1'), { auth: false })
  })
})
