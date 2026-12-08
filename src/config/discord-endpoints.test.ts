/**
 * Where "Discord" is: the REST base, the gateway address and posted links.
 *
 * Each defaults to Discord itself. The failure these guard is a quiet one: a
 * container pointed at another server that still sends its bot token, or one
 * call, to discord.com because a URL stayed hard-coded.
 */

import { resolveStandaloneConfig } from '@/config/standalone.js'
import { DEFAULT_DISCORD_API_BASE, DEFAULT_DISCORD_WEB_BASE, messageLink } from '@/config/discord-endpoints.js'

const ORIG = process.env

afterEach(() => {
  process.env = ORIG
})

function setEnv(vars: Record<string, string>): void {
  process.env = { ...ORIG, DISRECORD_DISCORD_TOKEN: 'bot-token', ...vars } as NodeJS.ProcessEnv
}

describe('resolveStandaloneConfig — discord endpoints', () => {
  it('points at Discord itself when nothing is set', () => {
    setEnv({})
    expect(resolveStandaloneConfig().discord).toEqual({
      apiBase: DEFAULT_DISCORD_API_BASE,
      gatewayUrl: undefined,
      webBase: DEFAULT_DISCORD_WEB_BASE,
    })
  })

  it('takes all three from the environment, without a trailing slash', () => {
    setEnv({
      DISRECORD_DISCORD_API_BASE: 'http://spacebar:3001/api/',
      DISRECORD_DISCORD_GATEWAY_URL: 'ws://spacebar-gateway:3002/',
      DISRECORD_DISCORD_WEB_BASE: 'https://chat.example.invalid/app',
    })
    expect(resolveStandaloneConfig().discord).toEqual({
      apiBase: 'http://spacebar:3001/api',
      gatewayUrl: 'ws://spacebar-gateway:3002',
      webBase: 'https://chat.example.invalid/app',
    })
  })

  it('treats an empty value as unset', () => {
    setEnv({ DISRECORD_DISCORD_API_BASE: '', DISRECORD_DISCORD_GATEWAY_URL: '' })
    const { discord } = resolveStandaloneConfig()
    expect(discord.apiBase).toBe(DEFAULT_DISCORD_API_BASE)
    expect(discord.gatewayUrl).toBeUndefined()
  })

  it.each([
    ['DISRECORD_DISCORD_API_BASE', 'spacebar:3001/api'],
    ['DISRECORD_DISCORD_API_BASE', 'ws://spacebar:3001/api'],
    ['DISRECORD_DISCORD_GATEWAY_URL', 'http://spacebar-gateway:3002'],
    ['DISRECORD_DISCORD_WEB_BASE', 'not a url'],
  ])('refuses to boot on a malformed %s, and does not echo the value', (name, value) => {
    setEnv({ [name]: value })
    expect(() => resolveStandaloneConfig()).toThrow(new RegExp(`Invalid ${name}`))
    try {
      resolveStandaloneConfig()
    } catch (err) {
      expect((err as Error).message).not.toContain(value)
    }
  })
})

describe('messageLink', () => {
  it('builds the link a Discord client uses', () => {
    expect(messageLink(DEFAULT_DISCORD_WEB_BASE, '10', '20', '30')).toBe('https://discord.com/channels/10/20/30')
  })

  it('follows the web base', () => {
    expect(messageLink('https://chat.example.invalid/app', '10', '20', '30')).toBe('https://chat.example.invalid/app/channels/10/20/30')
  })
})
