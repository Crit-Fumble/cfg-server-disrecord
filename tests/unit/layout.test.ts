/**
 * Where tests live, as docs/layout.md describes: beside the file they test. scripts/check-layer-order.mjs checks src/;
 * this checks the tests.
 *
 * - tests/unit holds only the tests that read the whole repo.
 * - A test in src/ is `<stem>.test.ts` or `<stem>.<aspect>.test.ts`, beside `<stem>.ts` (or the folder file `<stem>/<stem>.ts`).
 * - Every jest.mock-family path names a file: a mock of a path that resolves to nothing mocks nothing, and the import it
 *   meant to catch runs the real module.
 */
import fs from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '@tests/helpers/repo-root.js'

const SRC = path.join(REPO_ROOT, 'src')

/** Folders and files under tests/unit whose subject is the repo, not one module in src/. */
const WHOLE_REPO = ['tests/unit/scripts/', 'tests/unit/discord-rest-scan.test.ts', 'tests/unit/layout.test.ts']

const toPosix = (p: string) => p.split(path.sep).join('/')

function walk(dir: string, keep: (name: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, keep, out)
    else if (keep(entry.name)) out.push(toPosix(path.relative(REPO_ROOT, full)))
  }
  return out
}

const isTest = (name: string) => /\.test\.ts$/.test(name)

/** Tests under tests/unit that should sit beside a source file. */
function testsAwayFromSource(): string[] {
  return walk(path.join(REPO_ROOT, 'tests', 'unit'), isTest)
    .filter((f) => !WHOLE_REPO.some((w) => (w.endsWith('/') ? f.startsWith(w) : f === w)))
    .sort()
}

/** Tests in src/ that sit beside no file of their stem. */
function testsBesideNothing(): string[] {
  return walk(SRC, isTest)
    .filter((f) => {
      const dir = path.join(REPO_ROOT, path.dirname(f))
      const stem = path.basename(f).replace(/\.test\.ts$/, '').split('.')[0]
      return ![`${stem}.ts`, `${stem}/${stem}.ts`].some((name) => fs.existsSync(path.join(dir, name)))
    })
    .sort()
}

const MOCK_CALL = /jest\.(?:mock|doMock|unmock|requireActual|requireMock|createMockFromModule)\(\s*(['"`])([^'"`]+)\1([^)]*)/g

/** A mock-family path that is `@/`, `@tests/` or relative and resolves to no file. */
function unresolvedMocks(): string[] {
  const out: string[] = []
  const files = [...walk(path.join(REPO_ROOT, 'tests'), (n) => n.endsWith('.ts')), ...walk(SRC, isTest)]
  for (const file of files) {
    const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
    for (const match of text.matchAll(MOCK_CALL)) {
      const spec = match[2]
      if (/virtual\s*:\s*true/.test(match[3])) continue
      let base: string
      if (spec.startsWith('@/')) base = path.join(SRC, spec.slice(2))
      else if (spec.startsWith('@tests/')) base = path.join(REPO_ROOT, 'tests', spec.slice('@tests/'.length))
      else if (spec.startsWith('.')) base = path.resolve(REPO_ROOT, path.dirname(file), spec)
      else continue
      const bare = base.replace(/\.js$/, '')
      const candidates = [base, `${bare}.ts`, `${bare}.d.ts`, `${bare}.js`, `${bare}.json`]
      if (!candidates.some((c) => fs.existsSync(c) && fs.statSync(c).isFile())) out.push(`${file}: ${spec}`)
    }
  }
  return out.sort()
}

describe('tests sit beside their source', () => {
  it('keeps under tests/unit only the tests whose subject is the whole repo', () => {
    expect(testsAwayFromSource()).toEqual([])
  })

  it('names each test in src/ for the file beside it', () => {
    expect(testsBesideNothing()).toEqual([])
  })
})

describe('mocks name real files', () => {
  it('resolves every jest.mock-family path', () => {
    expect(unresolvedMocks()).toEqual([])
  })
})
