#!/usr/bin/env node
/**
 * check-layer-order — every file in its home, as docs/layout.md describes.
 *
 * `src/` is one package, and its top-level entries are its layers (LAYERS, below). An import may point sideways or down
 * a layer, never up: an upward import welds a layer to everything above it. Beside the layer order this checks the rest
 * of docs/layout.md that a file's own text shows:
 *   upwardImports               an import that points up a layer, a test's included: a test imports what the file
 *                               beside it may, and the shared helpers in tests/helpers/
 *   routesBypassingControllers  a route that imports clients/ (the logger aside) or services/ instead of calling a controller
 *   controllerToController      a controller that imports another controller
 *   controllersImportingFastify a controller that imports fastify
 *   impureUtils                 a utils/ file with I/O, process.env, an import above utils, or module state
 *   envOutsideConfig            a `process.env` read outside config/
 *   indexFiles                  an index.ts anywhere but src/index.ts (no barrels)
 *   over400Lines                a file over 400 lines, which becomes a folder (800 is the hard cap)
 *
 * Every rule holds at zero: there is no list of exceptions. Exit 1 (with a list) on any break, a top-level entry LAYERS
 * does not name, or an internal import that resolves to no file.
 *
 * Runs in .husky/pre-commit and as a step of ci.yml. It needs the TypeScript JS compiler API, which TypeScript 7
 * removes.
 */
import ts from 'typescript'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
// Overridable so the self-test (tests/repo/scripts/check-layer-order.test.ts) can run the shipped code path over a
// fixture tree.
const FIXTURE = Boolean(process.env.CFG_LAYERS_SRC)
const SRC = process.env.CFG_LAYERS_SRC ?? path.join(ROOT, 'src')

/**
 * Lowest layer first. Names on one line are one layer and may import each other. A name ending in `.ts` is a file
 * directly in `src/`, classified one by one. A new top-level entry has to be added here before the check passes: an
 * entry this list does not name would be checked by nothing.
 */
const LAYERS = [
  ['types'],
  ['config', 'utils', 'views'],
  ['clients'],
  ['services'],
  ['controllers'],
  ['plugins'],
  ['routes'],
  ['app.ts', 'cli.ts', 'index.ts', 'standalone.ts'],
]

/** What a utils/ file may import from src/: the layers at or below its own. */
const UTILS_MAY_IMPORT = new Set(['types', 'config', 'utils'])
/** Packages that do I/O or hold a server's state: a pure function imports none of them. */
const IMPURE_PACKAGES = [
  'fs', 'fs/promises', 'net', 'dns', 'dns/promises', 'http', 'https', 'http2', 'child_process', 'worker_threads',
  'cluster', 'dgram', 'tls', 'readline', 'fastify', 'pino', 'undici', 'ws', 'jose', 'discord.js',
]
const isImpurePackage = (spec) => {
  const bare = spec.replace(/^node:/, '')
  return (
    IMPURE_PACKAGES.some((name) => bare === name || bare.startsWith(`${name}/`)) ||
    ['@fastify/', '@discordjs/', '@aws-sdk/'].some((scope) => bare.startsWith(scope))
  )
}
const isFastify = (spec) => spec === 'fastify' || spec.startsWith('fastify/') || spec.startsWith('@fastify/')
/** The one client a route may import: a route logs. */
const LOGGER = 'clients/logger/logger.ts'

const MAX_LINES = 400
const HARD_MAX_LINES = 800
const IGNORED = new Set(['__mocks__', '__tests__', 'node_modules'])

/** A scanner that silently finds nothing reports a clean repo. If the number of internal imports collapses, fail. */
const MIN_EXPECTED_IMPORTS = FIXTURE ? 1 : 100

const toPosix = (p) => p.split(path.sep).join('/')
const headOf = (rel) => rel.split('/')[0]

const isTest = (name) => name.endsWith('.test.ts')

/**
 * The layer of a `src/`-relative path, or -1 when LAYERS does not name its top-level entry. A test directly in `src/` is
 * in the layer of the file it is named for, as one in a folder is in its folder's.
 */
function layerOf(rel) {
  const head = headOf(rel)
  const entry = head === rel && isTest(rel) ? `${rel.split('.')[0]}.ts` : head
  return LAYERS.findIndex((names) => names.includes(entry))
}

function collectFiles(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (IGNORED.has(entry.name)) continue
      out.push(...collectFiles(p))
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(p)
    }
  }
  return out
}

/**
 * Where an import lands inside `src/`.
 *   null                  — a package, or a relative path that leaves src/: outside this rule
 *   { to }                — the `src/`-relative file it names
 *   { unresolved: true }  — an `@/` or relative specifier that names no file
 */
function resolveInternal(fromRel, spec) {
  let target
  if (spec.startsWith('@/')) {
    target = spec.slice(2)
  } else if (/^\.\.?(\/|$)/.test(spec)) {
    // `./x` and `../x` only: a package name may start with a dot.
    target = toPosix(path.relative(SRC, path.resolve(path.dirname(path.join(SRC, fromRel)), spec)))
    if (target.startsWith('..')) return null
  } else {
    return null
  }
  // Source imports carry the emitted `.js` name; the file on disk is `.ts`.
  const bare = target.replace(/\.js$/, '')
  for (const candidate of [target, `${bare}.ts`, `${bare}.d.ts`, `${bare}/index.ts`]) {
    const full = path.join(SRC, candidate)
    if (fs.existsSync(full) && fs.statSync(full).isFile()) return { to: candidate }
  }
  return { unresolved: true }
}

/** Whether a file reads `process.env`, by the syntax tree, so a comment or a string that names it does not count. */
function readsEnv(source) {
  let found = false
  const visit = (node) => {
    if (found) return
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'env' &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'process'
    ) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

/**
 * Whether a file holds state of its own at module level: a `let`, a class, or a collection made at load. A collection
 * typed ReadonlySet or ReadonlyMap is a fixed table, not state.
 */
function holdsModuleState(source) {
  const STATEFUL = /^(Map|Set|WeakMap|WeakSet|EventEmitter)$/
  const READONLY = /^Readonly(Set|Map)\b/
  for (const statement of source.statements) {
    if (ts.isClassDeclaration(statement)) return true
    if (!ts.isVariableStatement(statement)) continue
    if ((statement.declarationList.flags & ts.NodeFlags.Let) !== 0) return true
    for (const decl of statement.declarationList.declarations) {
      const init = decl.initializer
      if (decl.type && READONLY.test(decl.type.getText(source))) continue
      if (init && ts.isNewExpression(init) && ts.isIdentifier(init.expression) && STATEFUL.test(init.expression.text)) return true
    }
  }
  return false
}

// ── scan ─────────────────────────────────────────────────────────────────────
const unclassified = fs
  .readdirSync(SRC, { withFileTypes: true })
  .filter((entry) => !IGNORED.has(entry.name))
  // A test beside a root file takes that file's layer.
  .filter((entry) => entry.isDirectory() || (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && !isTest(entry.name)))
  .map((entry) => entry.name)
  .filter((name) => layerOf(name) === -1)
  .sort()

const files = collectFiles(SRC).map((file) => toPosix(path.relative(SRC, file)))
const unresolved = []
const found = {
  upwardImports: new Set(),
  routesBypassingControllers: new Set(),
  controllerToController: new Set(),
  controllersImportingFastify: new Set(),
  impureUtils: new Set(),
  envOutsideConfig: new Set(),
  indexFiles: new Set(),
  over400Lines: new Set(),
}
let internalImports = 0

for (const from of files) {
  const text = fs.readFileSync(path.join(SRC, from), 'utf8')
  const head = headOf(from)
  if (isTest(from)) {
    // A test is held to the layers alone: it may set the environment, mock a service under a route, and run long.
    for (const { fileName: spec } of ts.preProcessFile(text, true, true).importedFiles) {
      const hit = resolveInternal(from, spec)
      if (!hit) continue
      if (hit.unresolved) unresolved.push(`${from} imports ${spec}`)
      else if (layerOf(hit.to) > layerOf(from)) found.upwardImports.add(`${from} -> ${hit.to}`)
    }
    continue
  }
  const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  if (lines > MAX_LINES) found.over400Lines.add(lines > HARD_MAX_LINES ? `${from} (${lines} lines, past the ${HARD_MAX_LINES}-line cap)` : from)
  if (path.posix.basename(from) === 'index.ts' && from !== 'index.ts') found.indexFiles.add(from)

  const source = ts.createSourceFile(from, text, ts.ScriptTarget.Latest, false)
  if (head !== 'config' && readsEnv(source)) found.envOutsideConfig.add(from)
  let impure = head === 'utils' && holdsModuleState(source)

  // The compiler's own pre-scan: static imports, `export ... from`, `require()` and `import()` with a literal,
  // type-only included. A type-only import upward is still a dependency on the layer above.
  for (const { fileName: spec } of ts.preProcessFile(text, true, true).importedFiles) {
    if (head === 'controllers' && isFastify(spec)) found.controllersImportingFastify.add(`${from} imports ${spec}`)
    if (head === 'utils' && isImpurePackage(spec)) impure = true
    const hit = resolveInternal(from, spec)
    if (!hit) continue
    if (hit.unresolved) {
      unresolved.push(`${from} imports ${spec}`)
      continue
    }
    internalImports += 1
    const toHead = headOf(hit.to)
    if (layerOf(hit.to) > layerOf(from)) found.upwardImports.add(`${from} -> ${hit.to}`)
    if (head === 'routes' && (toHead === 'services' || (toHead === 'clients' && hit.to !== LOGGER))) {
      found.routesBypassingControllers.add(from)
    }
    if (head === 'controllers' && toHead === 'controllers') found.controllerToController.add(`${from} -> ${hit.to}`)
    if (head === 'utils' && !UTILS_MAY_IMPORT.has(toHead)) impure = true
  }
  if (head === 'utils' && (impure || readsEnv(source))) found.impureUtils.add(from)
}

// ── report ───────────────────────────────────────────────────────────────────
const fail = (headline, lines, advice) => {
  console.error(`\n✗ layout: ${headline}\n`)
  for (const line of lines) console.error(`  ${line}`)
  console.error(`\n${advice}`)
}

let failed = false

if (unclassified.length) {
  failed = true
  fail(
    `${unclassified.length} top-level entr${unclassified.length === 1 ? 'y' : 'ies'} under src/ that LAYERS does not name`,
    unclassified,
    'Add it to LAYERS in scripts/check-layer-order.mjs, at the lowest layer its imports allow.',
  )
}
if (unresolved.length) {
  failed = true
  fail(`${unresolved.length} internal import(s) that resolve to no file`, unresolved.sort(), 'Fix the specifier. An import this check cannot place is an import it cannot judge.')
}
if (!unclassified.length && internalImports < MIN_EXPECTED_IMPORTS) {
  failed = true
  fail(
    `found ${internalImports} internal import(s) in ${files.length} file(s), expected at least ${MIN_EXPECTED_IMPORTS}`,
    [],
    'The scan is broken (a moved src/, a changed import style), not the code. Fix the scan.',
  )
}
const ADVICE = {
  upwardImports:
    'Move the imported file down to the layer of its lowest consumer, or pass the value in from above. A test that goes\n' +
    'through a higher layer belongs beside the highest file it goes through (docs/layout.md, Tests).\n' +
    `Layers, lowest first: ${LAYERS.map((names) => names.join(', ')).join(' < ')}`,
  routesBypassingControllers: 'A route parses, calls one controller in controllers/<domain>/, and replies (docs/layout.md).',
  controllerToController: 'Move what both use into services/<domain>/, and call it from each.',
  controllersImportingFastify: 'A controller takes plain values and returns data; its route speaks HTTP.',
  impureUtils: 'utils/ holds pure functions: move I/O to clients/, state and shared logic to services/, env to config/.',
  envOutsideConfig: 'Read it in config/ and import the value (or a function, where the code reads it at call time).',
  indexFiles: 'Name the file for what it holds and import it by that name; a barrel makes every importer depend on all.',
  over400Lines: 'Split it into a folder: Foo/Foo.ts with its parts beside it (docs/layout.md).',
}

for (const [rule, actual] of Object.entries(found)) {
  if (!actual.size) continue
  failed = true
  fail(`${actual.size} ${rule} break(s)`, [...actual].sort(), ADVICE[rule])
}

if (failed) process.exit(1)
console.log(`✓ layout: nothing breaks docs/layout.md (files: ${files.length}, internal imports: ${internalImports})`)
