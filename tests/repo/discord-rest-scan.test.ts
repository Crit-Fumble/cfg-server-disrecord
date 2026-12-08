/**
 * Every Discord REST call goes through DiscordRest (clients/discord/rest/rest.ts), so a hosted recording's calls reach
 * Discord through core-server. A new one written straight on discord.js fails here. What may stay direct, file by file:
 *
 *   - clients/discord/rest/direct.ts         the self-hosted implementation itself
 *   - clients/discord/gateway.ts and services/voice/voice-capture/voice-capture.ts: the gateway and the voice connection
 *   - clients/discord/voice-channel.ts       the voice channel discord.js already holds
 *   - services/discord/thread-poster.ts      the MP3 uploads (owner, 2026-11-27)
 *   - consent-manager/clicks.ts and session-end.ts: answers to a button click, which only a self-hosted worker gets
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { REPO_ROOT } from '@tests/helpers/repo-root.js'

const SRC = join(REPO_ROOT, 'src')

/** A call on a discord.js channel, thread, message, guild, member, user or webhook that asks Discord something. */
const REST_CALL = new RegExp(
  [
    /\b(?:channels|guilds|users|members|messages|threads)\.(?:fetch\w*|create|add|remove|edit|delete)\(/,
    /(?<!\brest)\.(?:fetchWebhooks?|createWebhook|createDM|bulkDelete|fetchActive|startThread)\(/,
    /\b(?:channel|thread|msg|message|GuildTextBasedChannel\))\.(?:send|edit|delete|reply|react|pin)\(/,
    /\binteraction\s*\.(?:reply|update|deferReply|deferUpdate|editReply|followUp)\(/,
    /\bclient\.rest\b|\bnew REST\(|discord\.com\/api/,
  ]
    .map((r) => r.source)
    .join('|'),
  'g',
)

const ALLOWED: Record<string, RegExp> = {
  'clients/discord/rest/direct.ts': /./,
  'config/discord-endpoints.ts': /^discord\.com\/api$/,
  'clients/discord/voice-channel.ts': /^channels\.fetch\($/,
  'services/discord/thread-poster.ts': /^(?:channels\.fetch\(|GuildTextBasedChannel\)\.send\()$/,
  'clients/discord/gateway.ts': /./,
  'services/voice/voice-capture/voice-capture.ts': /./,
  'services/consent/consent-manager/clicks.ts': /^interaction\s*\./,
  'services/recording/session-runner/session-end.ts': /^interaction\s*\./,
}

/** Every source file in src/; a test beside its source is not one. */
function sources(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')
        ? [join(dir, e.name)]
        : [],
  )
}

/** Comments dropped; the `://` of an address is not one. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

function callsIn(file: string, text: string): string[] {
  const allowed = ALLOWED[file]
  return Array.from(code(text).matchAll(REST_CALL), (m) => m[0]).filter((call) => !allowed?.test(call))
}

it('no Discord REST call is made outside DiscordRest', () => {
  const files = sources()
  expect(files.length).toBeGreaterThan(30)
  const found = files.flatMap((f) => {
    const file = relative(SRC, f)
    return callsIn(file, readFileSync(f, 'utf8')).map((call) => `${file}: ${call}`)
  })
  expect(found).toEqual([])
})

it.each([
  'const c = await this.client.channels.fetch(id)',
  'await channel.send({ content })',
  'await (channel as GuildTextBasedChannel).send({ files })',
  'await msg.edit({ content })',
  'await thread.members.add(userId)',
  'await channel.createWebhook({ name })',
  'await interaction.reply({ content })',
  "await fetch('https://discord.com/api/v10/users/1')",
])('the scan sees %s', (line) => {
  expect(callsIn('recording/new-file.ts', line)).toHaveLength(1)
})

it('every file it allows something in still makes such a call', () => {
  const idle = Object.keys(ALLOWED).filter((file) => code(readFileSync(join(SRC, file), 'utf8')).match(REST_CALL) === null)
  expect(idle).toEqual([])
})
