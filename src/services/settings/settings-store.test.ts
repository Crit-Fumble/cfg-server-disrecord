/**
 * DisRecord settings store — the container's own record of how it behaves, and its durability under the unhappy
 * paths: missing file, corrupt file, simultaneous saves. The document's own rules are pinned beside
 * utils/settings-document.ts.
 */
import { chmod, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileSettingsStore } from '@/services/settings/settings-store.js'
import { SettingsWriteError } from '@/clients/settings-file.js'

const GUILD = '100000000000000001'
const CHANNEL = '200000000000000002'
const OTHER_CHANNEL = '200000000000000003'

function makeLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(function (this: unknown) {
      return this
    }),
  } as never
}

let dir: string
let path: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'disrecord-settings-'))
  path = join(dir, 'worlds.json')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('FileSettingsStore', () => {
  it('returns nothing on first run, without creating a file', async () => {
    const store = new FileSettingsStore({ path, logger: makeLogger() })
    expect((await store.load()).worlds).toEqual({})
    await expect(readFile(path, 'utf-8')).rejects.toThrow()
  })

  it('round-trips across store instances', async () => {
    const write = new FileSettingsStore({ path, logger: makeLogger() })
    await write.setWorldDefaults(GUILD, { transcriptionEnabled: false })
    await write.setScene(GUILD, CHANNEL, { keywords: ['Keawe'] })

    const read = new FileSettingsStore({ path, logger: makeLogger() })
    expect(await read.effective(GUILD, CHANNEL)).toEqual({
      keywords: ['Keawe'],
      transcriptionEnabled: false,
    })
  })

  it('clearScene makes the channel inherit again', async () => {
    const store = new FileSettingsStore({ path, logger: makeLogger() })
    await store.setWorldDefaults(GUILD, { keywords: ['world'] })
    await store.setScene(GUILD, CHANNEL, { keywords: ['scene'] })
    expect((await store.effective(GUILD, CHANNEL)).keywords).toEqual(['scene'])

    await store.clearScene(GUILD, CHANNEL)
    expect((await store.effective(GUILD, CHANNEL)).keywords).toEqual(['world'])
  })

  it('keeps every write when several land at once', async () => {
    const store = new FileSettingsStore({ path, logger: makeLogger() })
    await Promise.all([
      store.setScene(GUILD, CHANNEL, { keywords: ['a'] }),
      store.setScene(GUILD, OTHER_CHANNEL, { keywords: ['b'] }),
      store.setWorldDefaults(GUILD, { transcriptionEnabled: false }),
    ])

    // Unserialized read-modify-write would drop all but the last.
    const file = await store.load()
    expect(Object.keys(file.worlds[GUILD].scenes).sort()).toEqual([CHANNEL, OTHER_CHANNEL].sort())
    expect(file.worlds[GUILD].defaults.transcriptionEnabled).toBe(false)
  })

  it('never persists a planted credential', async () => {
    const store = new FileSettingsStore({ path, logger: makeLogger() })
    await store.setScene(GUILD, CHANNEL, {
      keywords: ['ok'],
      discordToken: 'PLANTED-BOT-TOKEN',
    } as never)

    expect(await readFile(path, 'utf-8')).not.toContain('PLANTED')
  })

  it('REFUSES to overwrite a corrupt file when the FIRST operation is a write', async () => {
    await writeFile(path, '{ not json at all', 'utf-8')
    const logger = makeLogger()
    const store = new FileSettingsStore({ path, logger })

    // ⚠️ No read first. That ordering is the whole test: the guard is only
    // ARMED by a read, so a guard checked at the head of the write queue lets
    // the first operation of a process sail past it, read an empty document,
    // and rename that emptiness over the operator's config. A load() here
    // would make this test pass with that bug live.
    await expect(store.setScene(GUILD, CHANNEL, { keywords: ['x'] })).rejects.toThrow(SettingsWriteError)

    expect(await readFile(path, 'utf-8')).toBe('{ not json at all')
    expect((logger as unknown as { error: jest.Mock }).error).toHaveBeenCalled()
  })

  it('REFUSES to overwrite a file that exists but cannot be read', async () => {
    await writeFile(path, '{"version":1,"worlds":{}}', 'utf-8')
    await chmod(path, 0o000)
    const store = new FileSettingsStore({ path, logger: makeLogger() })

    // Unreadable is the same danger as unparseable — an EACCES bind mount must
    // not be silently replaced with an empty document.
    await expect(store.setScene(GUILD, CHANNEL, { keywords: ['x'] })).rejects.toThrow(SettingsWriteError)

    await chmod(path, 0o600)
    expect(await readFile(path, 'utf-8')).toBe('{"version":1,"worlds":{}}')
  })

  it('an explicit import CAN replace a corrupt file — the repair path', async () => {
    await writeFile(path, '{ not json at all', 'utf-8')
    const store = new FileSettingsStore({ path, logger: makeLogger() })

    // Refusing this too would leave an operator whose file got truncated with
    // no way back except deleting it by hand.
    await store.replaceAll({
      version: 1,
      worlds: { [GUILD]: { defaults: { keywords: ['restored'] }, scenes: {} } },
    })
    expect((await store.world(GUILD))?.defaults.keywords).toEqual(['restored'])

    // ...and ordinary writes work again afterwards, rather than staying locked
    // until the container restarts.
    await store.setScene(GUILD, CHANNEL, { keywords: ['after'] })
    expect((await store.effective(GUILD, CHANNEL)).keywords).toEqual(['after'])
  })

  it('surfaces an I/O failure instead of reporting success', async () => {
    // A directory where the file should be: open() fails with EISDIR.
    const store = new FileSettingsStore({ path: dir, logger: makeLogger() })
    await expect(store.setScene(GUILD, CHANNEL, { keywords: ['x'] })).rejects.toThrow(SettingsWriteError)
  })

  it('replaceAll normalizes the uploaded document', async () => {
    const store = new FileSettingsStore({ path, logger: makeLogger() })
    await store.replaceAll({
      version: 1,
      worlds: {
        [GUILD]: {
          defaults: { keywords: ['kept'], discordToken: 'PLANTED' },
          scenes: {},
        },
      },
    } as never)

    expect(await readFile(path, 'utf-8')).not.toContain('PLANTED')
    expect((await store.world(GUILD))?.defaults.keywords).toEqual(['kept'])
  })

  it('REFUSES to store an id the reader would throw away', async () => {
    const store = new FileSettingsStore({ path, logger: makeLogger() })

    // The read path drops non-snowflake keys (parseSettingsFile). Without this
    // guard a write with a malformed id would succeed, land on disk, and be gone
    // by the next read — a silent write-then-lose. Loud beats silent.
    await expect(store.setScene('guild-1', CHANNEL, { keywords: ['x'] })).rejects.toThrow(/snowflake/)
    await expect(store.setScene(GUILD, 'vc-1', { keywords: ['x'] })).rejects.toThrow(/snowflake/)
    await expect(store.setWorldDefaults('not-an-id', {})).rejects.toThrow(/snowflake/)

    await expect(readFile(path, 'utf-8')).rejects.toThrow()
  })

  it('creates the parent directory when it is missing', async () => {
    const nested = join(dir, 'a', 'b', 'worlds.json')
    const store = new FileSettingsStore({ path: nested, logger: makeLogger() })
    await store.setScene(GUILD, CHANNEL, { keywords: ['ok'] })

    expect((await store.effective(GUILD, CHANNEL)).keywords).toEqual(['ok'])
  })
})
