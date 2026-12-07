#!/usr/bin/env node
/**
 * check-dist-aliases — no `@/` import survives in dist/.
 *
 * src imports by alias (`@/recording/ffmpeg.js`), and `tsc-alias` rewrites each one to a relative path after `tsc`
 * emits. An alias it misses compiles cleanly and fails only when Node loads the file in the image, so the build runs
 * this last and fails on any it finds.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist')
const ALIAS = /(?:\bfrom|\bimport|\bimport\(|\brequire\()\s*(['"])@(?:tests)?\/[^'"]*\1/g

const files = fs.readdirSync(DIST, { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => path.join(DIST, f))
const found = files.flatMap((file) =>
  [...fs.readFileSync(file, 'utf8').matchAll(ALIAS)].map((m) => `${path.relative(DIST, file)}: ${m[0]}`),
)
if (files.length === 0) {
  console.error('check-dist-aliases: dist/ holds no .js file; run the build first')
  process.exit(1)
}
if (found.length > 0) {
  console.error(`check-dist-aliases: ${found.length} alias import(s) left in dist/:\n  ${found.join('\n  ')}`)
  process.exit(1)
}
console.log(`check-dist-aliases: ${files.length} files, no alias left`)
