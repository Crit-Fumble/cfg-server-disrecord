/**
 * CoreServerClient.relayDiscord — one Discord REST call through core-server's
 * POST /api/v1/recording/discord (cfg-core-server#1112).
 *
 *   - the body is { installationId, op, ...fields } with the session bearer
 *   - a 200 is Discord's own { status, body }, handed back untouched (a 404 from
 *     Discord is still a resolved call: the caller reads it)
 *   - the relay's own refusals throw DiscordRelayError with its `error` code,
 *     its status, and Retry-After on a 429
 *   - an unreachable core-server throws too; a self-host client never calls fetch
 */
import { CoreServerClient } from '@/clients/core-server/core-server.js'
import { DiscordRelayError } from '@/clients/core-server/payloads.js'
import type { CfgHostedConfig } from '@/config/standalone.js'
import { logger } from '@/clients/logger/logger.js'

const HOSTED: CfgHostedConfig = {
  coreServerUrl: 'http://core:3001/',
  coreServerToken: 'jwt-token',
  installationId: 'inst-1',
  userId: 'user-1',
  size: 'small',
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

describe('CoreServerClient.relayDiscord', () => {
  let fetchSpy: jest.SpyInstance
  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch')
  })
  afterEach(() => {
    fetchSpy.mockRestore()
  })

  it('posts the op and its fields with the installation id and the session bearer', async () => {
    fetchSpy.mockResolvedValue(json({ status: 200, body: { id: 'c-1' } }))
    const result = await new CoreServerClient(HOSTED, logger).relayDiscord('channel.read', { channelId: 'c-1' })
    expect(result).toEqual({ status: 200, body: { id: 'c-1' } })
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('http://core:3001/api/v1/recording/discord')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer jwt-token')
    expect(JSON.parse(init.body as string)).toEqual({ installationId: 'inst-1', op: 'channel.read', channelId: 'c-1' })
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it("hands back Discord's own failure as a resolved call", async () => {
    fetchSpy.mockResolvedValue(json({ status: 404, body: { code: 10003, message: 'Unknown Channel' } }))
    await expect(new CoreServerClient(HOSTED, logger).relayDiscord('channel.read', { channelId: 'x' })).resolves.toEqual({
      status: 404,
      body: { code: 10003, message: 'Unknown Channel' },
    })
  })

  it("throws the relay's own refusal with its code and status", async () => {
    fetchSpy.mockResolvedValue(json({ error: 'outside_recording' }, 403))
    const err = await new CoreServerClient(HOSTED, logger).relayDiscord('channel.read', { channelId: 'x' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DiscordRelayError)
    expect(err).toMatchObject({ reason: 'outside_recording', status: 403, retryAfterSec: null })
  })

  it('carries Retry-After on a 429', async () => {
    fetchSpy.mockResolvedValue(json({ error: 'rate_limited' }, 429, { 'retry-after': '7' }))
    const err = await new CoreServerClient(HOSTED, logger).relayDiscord('message.post', {}).catch((e: unknown) => e)
    expect(err).toMatchObject({ reason: 'rate_limited', status: 429, retryAfterSec: 7 })
  })

  it('throws when core-server cannot be reached', async () => {
    fetchSpy.mockRejectedValue(new TypeError('fetch failed'))
    const err = await new CoreServerClient(HOSTED, logger).relayDiscord('channel.read', { channelId: 'x' }).catch((e: unknown) => e)
    expect(err).toMatchObject({ reason: 'unreachable', status: null })
  })

  it('throws on a 200 that is not an { status, body } answer', async () => {
    fetchSpy.mockResolvedValue(json({ ok: true }))
    const err = await new CoreServerClient(HOSTED, logger).relayDiscord('channel.read', { channelId: 'x' }).catch((e: unknown) => e)
    expect(err).toMatchObject({ reason: 'bad_answer' })
  })

  it('self-host never calls fetch', async () => {
    await expect(new CoreServerClient(undefined, logger).relayDiscord('channel.read', {})).rejects.toMatchObject({
      reason: 'not_hosted',
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
