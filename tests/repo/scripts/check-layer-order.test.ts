/**
 * scripts/check-layer-order.mjs — the layout rules, each held at zero.
 *
 * The check is only worth having if it fails when it should: on a break of any rule, on a directory nobody classified,
 * on an import it cannot place, and on a scan that found nothing. Each of those is a way for a structural guard to go
 * green while guarding nothing, so each has a case here.
 *
 * Runs the real script as a subprocess over a fixture tree via CFG_LAYERS_SRC, so it exercises the shipped code path
 * rather than a re-implementation of it.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REPO_ROOT } from '@tests/helpers/repo-root.js'

const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-layer-order.mjs')

/** A tree that obeys docs/layout.md: index → routes → controllers → services → clients → config, with a view. */
const CLEAN: Record<string, string> = {
  'config/settings.ts': `export const settings = { port: 1 }\n`,
  'clients/logger/logger.ts': `import { settings } from '@/config/settings.js'\nexport const logger = { port: settings.port }\n`,
  'services/widgets/load.ts': `import { settings } from '@/config/settings.js'\nexport const load = () => settings.port\n`,
  'controllers/widgets/list.ts': `import { load } from '@/services/widgets/load.js'\nexport const listWidgets = () => load()\n`,
  'views/page.ts': `import { settings } from '@/config/settings.js'\nexport const PAGE = \`<p>\${settings.port}</p>\`\n`,
  'routes/widgets.ts':
    `import { listWidgets } from '@/controllers/widgets/list.js'\nimport { PAGE } from '@/views/page.js'\n` +
    `export const handler = () => [listWidgets(), PAGE]\n`,
  'index.ts': `import { handler } from './routes/widgets.js'\nhandler()\n`,
}

const UPWARD = { 'services/widgets/bad.ts': `import { handler } from '@/routes/widgets.js'\nexport const again = handler\n` }
const UPWARD_ID = 'services/widgets/bad.ts -> routes/widgets.ts'

/** Run the checker over a fixture tree; returns its combined output and exit code. */
function runChecker(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'layers-fixture-'))
  try {
    const src = path.join(dir, 'src')
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true })
      fs.writeFileSync(path.join(src, rel), body)
    }
    const env: NodeJS.ProcessEnv = { ...process.env, CFG_LAYERS_SRC: src }
    try {
      const out = execFileSync('node', [SCRIPT], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
      return { code: 0, out }
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string }
      return { code: err.status ?? -1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe('check-layer-order: the layer order', () => {
  it('passes a tree that obeys every rule', () => {
    const { code, out } = runChecker(CLEAN)
    expect(code).toBe(0)
    expect(out).toContain('nothing breaks docs/layout.md')
  })

  it('fails on an import that points up a layer, naming both files', () => {
    const { code, out } = runChecker({ ...CLEAN, ...UPWARD })
    expect(code).toBe(1)
    expect(out).toContain(UPWARD_ID)
  })

  it('counts a type-only import', () => {
    const { code, out } = runChecker({
      ...CLEAN,
      'services/widgets/types.ts': `import type { handler } from '@/routes/widgets.js'\nexport type Handler = typeof handler\n`,
    })
    expect(code).toBe(1)
    expect(out).toContain('services/widgets/types.ts -> routes/widgets.ts')
  })

  it('follows a relative import the same way as an aliased one', () => {
    const { code, out } = runChecker({
      ...CLEAN,
      'services/widgets/relative.ts': `import { handler } from '../../routes/widgets.js'\nexport const again = handler\n`,
    })
    expect(code).toBe(1)
    expect(out).toContain('services/widgets/relative.ts -> routes/widgets.ts')
  })

  it('keeps a view to the layers below clients', () => {
    const { code, out } = runChecker({
      ...CLEAN,
      'views/logged.ts': `import { logger } from '@/clients/logger/logger.js'\nexport const LOGGED = String(logger.port)\n`,
    })
    expect(code).toBe(1)
    expect(out).toContain('views/logged.ts -> clients/logger/logger.ts')
  })

  it('treats the entry files as the top layer', () => {
    const { code, out } = runChecker({ ...CLEAN, 'utils/boot.ts': `import '@/index.js'\nexport const booted = true\n` })
    expect(code).toBe(1)
    expect(out).toContain('utils/boot.ts -> index.ts')
  })

  it('holds a test to the layer of the file beside it', () => {
    const reaching = `import { load } from './load.js'\nimport { handler } from '@/routes/widgets.js'\nload(); handler()\n`
    const { code, out } = runChecker({ ...CLEAN, 'services/widgets/load.test.ts': reaching })
    expect(code).toBe(1)
    expect(out).toContain('services/widgets/load.test.ts -> routes/widgets.ts')
  })

  it('puts a test directly in src/ in the layer of the file it is named for', () => {
    const through = `import { handler } from './routes/widgets.js'\nhandler()\n`
    const { code, out } = runChecker({ ...CLEAN, 'index.widgets.integration.test.ts': through })
    expect(code).toBe(0)
    expect(out).toContain('nothing breaks docs/layout.md')
  })

  it('lets a test import the shared helpers in tests/', () => {
    const helped = `import { load } from './load.js'\nimport { REPO_ROOT } from '@tests/helpers/repo-root.js'\nload(); void REPO_ROOT\n`
    const { code } = runChecker({ ...CLEAN, 'services/widgets/load.test.ts': helped })
    expect(code).toBe(0)
  })

  it('ignores packages and paths that leave src/', () => {
    const { code } = runChecker({
      ...CLEAN,
      'config/version.ts':
        `import pkg from '../../package.json'\nimport fastify from 'fastify'\nexport const all = [pkg, fastify]\n`,
    })
    expect(code).toBe(0)
  })
})

describe('check-layer-order: nothing passes by not being looked at', () => {
  it('fails on a top-level directory LAYERS does not name', () => {
    const { code, out } = runChecker({ ...CLEAN, 'widgets/thing.ts': `export const thing = 1\n` })
    expect(code).toBe(1)
    expect(out).toContain('that LAYERS does not name')
    expect(out).toMatch(/^ {2}widgets$/m)
  })

  it('fails on a top-level file LAYERS does not name', () => {
    const { code, out } = runChecker({ ...CLEAN, 'worker.ts': `export const worker = 1\n` })
    expect(code).toBe(1)
    expect(out).toMatch(/^ {2}worker\.ts$/m)
  })

  it('reads a ReadonlySet table in utils/ as pure, and a plain Set as state', () => {
    expect(runChecker({ ...CLEAN, 'utils/kinds.ts': `export const KINDS: ReadonlySet<string> = new Set(['a'])\n` }).code).toBe(0)
    const { code, out } = runChecker({ ...CLEAN, 'utils/seen.ts': `export const seen = new Set<string>()\n` })
    expect(code).toBe(1)
    expect(out).toMatch(/^ {2}utils\/seen\.ts$/m)
  })

  it('reads a test beside a root file as no layer, whatever it imports', () => {
    const { code } = runChecker({ ...CLEAN, 'index.timing.test.ts': `import { handler } from './routes/widgets.js'\n` })
    expect(code).toBe(0)
  })

  it('fails on an internal import that resolves to no file', () => {
    const { code, out } = runChecker({
      ...CLEAN,
      'services/widgets/lost.ts': `import { nope } from '@/config/missing.js'\nexport const lost = nope\n`,
    })
    expect(code).toBe(1)
    expect(out).toContain('services/widgets/lost.ts imports @/config/missing.js')
  })

  it('fails when the scan finds no internal imports at all', () => {
    const { code, out } = runChecker({ 'config/settings.ts': `export const settings = { port: 1 }\n` })
    expect(code).toBe(1)
    expect(out).toContain('The scan is broken')
  })
})

describe('check-layer-order: the rest of docs/layout.md', () => {
  /** A file of exactly `n` lines. */
  const lines = (n: number) => `${Array.from({ length: n }, (_, i) => `export const v${i} = ${i}`).join('\n')}\n`

  it.each([
    ['a route that calls a service itself', { 'routes/direct.ts': `import { load } from '@/services/widgets/load.js'\nexport const h = load\n` }, 'routes/direct.ts'],
    [
      'a route that calls a client other than the logger',
      {
        'clients/discord/rest.ts': `export const rest = {}\n`,
        'routes/rest.ts': `import { rest } from '@/clients/discord/rest.js'\nexport const h = rest\n`,
      },
      'routes/rest.ts',
    ],
    [
      'a controller that imports another',
      { 'controllers/widgets/count.ts': `import { listWidgets } from './list.js'\nexport const count = () => listWidgets()\n` },
      'controllers/widgets/count.ts -> controllers/widgets/list.ts',
    ],
    ['a util that does I/O', { 'utils/read.ts': `import fs from 'fs'\nexport const read = () => fs.readFileSync('x')\n` }, 'utils/read.ts'],
    ['a util that talks to Discord', { 'utils/guild.ts': `import { Client } from 'discord.js'\nexport const make = () => new Client({ intents: [] })\n` }, 'utils/guild.ts'],
    ['a util that holds state', { 'utils/counter.ts': `let n = 0\nexport const next = () => ++n\n` }, 'utils/counter.ts'],
    ['a util that reads env', { 'utils/flag.ts': `export const flag = () => process.env.FLAG === '1'\n` }, 'utils/flag.ts'],
    ['an env read outside config', { 'services/widgets/env.ts': `export const port = () => process.env.PORT\n` }, 'services/widgets/env.ts'],
    ['a barrel', { 'services/widgets/index.ts': `export { load } from './load.js'\n` }, 'services/widgets/index.ts'],
    ['a file over 400 lines', { 'services/widgets/long.ts': lines(401) }, 'services/widgets/long.ts'],
  ])('fails on %s', (_name, extra, id) => {
    const { code, out } = runChecker({ ...CLEAN, ...extra })
    expect(code).toBe(1)
    expect(out).toContain(id)
  })

  it('lets a route log through clients/logger/logger.ts', () => {
    const { code } = runChecker({
      ...CLEAN,
      'routes/logged.ts': `import { logger } from '@/clients/logger/logger.js'\nexport const h = () => logger.port\n`,
    })
    expect(code).toBe(0)
  })

  it('does not count a comment or a string that names process.env', () => {
    const { code } = runChecker({ ...CLEAN, 'services/widgets/doc.ts': `// reads process.env.PORT in config\nexport const note = 'process.env'\n` })
    expect(code).toBe(0)
  })

  it('fails on a controller that imports fastify', () => {
    const { code, out } = runChecker({
      ...CLEAN,
      'controllers/widgets/http.ts': `import type { FastifyReply } from 'fastify'\nexport const send = (r: FastifyReply) => r\n`,
    })
    expect(code).toBe(1)
    expect(out).toContain('controllers/widgets/http.ts imports fastify')
  })

  it('fails on a file over 800 lines, naming the cap', () => {
    const { code, out } = runChecker({ ...CLEAN, 'services/widgets/huge.ts': lines(801) })
    expect(code).toBe(1)
    expect(out).toContain('services/widgets/huge.ts (801 lines, past the 800-line cap)')
  })
})
