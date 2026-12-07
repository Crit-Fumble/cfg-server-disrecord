/**
 * The settings document on disk: one JSON file, read with a guard against overwriting one it could not read, written
 * atomically, one change at a time.
 *
 * ## Note for the next reader: yes, this duplicates `clients/consent-store.ts`
 *
 * Deliberately. The atomic write, the serialized queue and the
 * refuse-to-overwrite-a-corrupt-file rule are ~80 lines that took real
 * incidents to get right, and they are copied rather than extracted because
 * extracting at the SECOND use is guessing where the seam goes. Two stores is
 * fine; a wrong abstraction is not. **Extract a shared JSON document store at
 * the third one, not this one.**
 *
 * Consent stays in its own separate file for a different reason: it is a legal
 * record about third parties and must never ride along in a user-downloadable
 * settings export.
 */

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { emptySettingsFile, parseSettingsFile } from '@/utils/settings-document.js'
import type { DisrecordSettingsFile } from '@/types/settings.js'
import type { Logger } from '@/clients/logger/logger.js'

/**
 * A write did not reach disk. Thrown rather than swallowed so a route cannot
 * answer 200 for a change that never persisted — "saved" when nothing was
 * saved is worse than an error.
 */
export class SettingsWriteError extends Error {
  constructor(
    message: string,
    /** `locked` — the file is unreadable and would be destroyed. `io` — the write itself failed. */
    readonly reason: 'locked' | 'io',
  ) {
    super(message)
    this.name = 'SettingsWriteError'
  }
}

/**
 * The settings document on disk, as one JSON file.
 *
 * One file, not a directory per guild: a realistic instance is a handful of
 * guilds with a few configured channels each — well under 100 KB — and a single
 * file makes "download my settings" a `readFile` instead of a zip dependency.
 * If this ever passes ~1 MB, or gains a per-channel blob field, THEN split per
 * guild. Not before.
 */
export class SettingsFile {
  private readonly path: string
  private readonly logger: Logger
  /** Write queue — every mutation chains onto the previous one. */
  private tail: Promise<void> = Promise.resolve()
  /**
   * Set when the file EXISTS but we could not turn it into a document —
   * unparseable, or unreadable (EACCES on a root-owned bind mount, EIO, a
   * directory in its place). Ordinary writes are then refused, because the
   * alternative is renaming an empty document over configuration we merely
   * failed to read.
   *
   * Cleared by a successful forced write (an import), which is the deliberate
   * repair path — otherwise fixing the file would still leave the store locked
   * until the container restarted.
   *
   * ⚠️ Enforced in {@link write}, NOT in the queue. See the note there.
   */
  private writeLocked = false

  constructor(params: { path: string; logger: Logger }) {
    this.path = params.path
    this.logger = params.logger
  }


  /**
   * Chain a mutation onto the write queue. Several people can save at the same
   * instant; an unserialized read-modify-write would drop all but the last.
   */
  enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.tail.then(async () => {
      // ⛔ The write lock is NOT checked here, deliberately: the flag is only
      // armed by `read()`, which runs INSIDE work(), so on the first operation
      // of a process a check here would pass, the read would then arm the flag
      // and return an empty document, and the write would rename that emptiness
      // over the corrupt file — a guard that works only from the second
      // operation onward. It lives in `write()`, which is the only place that
      // can actually destroy anything.
      await work()
    })
    // Keep the chain alive even if this write threw — one failure must not
    // wedge every later save.
    this.tail = run.catch(() => undefined)
    return run
  }

  async read(): Promise<DisrecordSettingsFile> {
    let raw: string
    try {
      raw = await readFile(this.path, 'utf-8')
    } catch (err) {
      // A MISSING file is the normal first-run state — writing is safe, because
      // there is nothing to destroy.
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return emptySettingsFile()
      // Anything else means the file is THERE and we could not read it —
      // EACCES on a root-owned bind mount, EIO, a directory in its place. That
      // is the same danger as a corrupt file and gets the same lock: without it,
      // the next write would rename an empty document over configuration that
      // was merely unreadable.
      this.writeLocked = true
      this.logger.error(
        { err, path: this.path },
        'settings store exists but is unreadable — REFUSING to write it. Running on env ' +
          'defaults this run; fix permissions or remove the file to restore persistence.',
      )
      return emptySettingsFile()
    }
    try {
      return parseSettingsFile(JSON.parse(raw))
    } catch (err) {
      this.writeLocked = true
      this.logger.error(
        { err, path: this.path },
        'settings store is corrupt — REFUSING to write it. Running on env defaults this run; ' +
          'fix or remove the file, or PUT /v1/settings/import a good copy.',
      )
      return emptySettingsFile()
    }
  }

  /**
   * Persist the document.
   *
   * ⛔ THIS is where the write lock is enforced — the only place that can
   * actually destroy someone's configuration. Checking it any earlier fails
   * open: the lock is armed by `read()`, so a check that runs before the read
   * passes on the first operation of a process and lets an empty document
   * overwrite a corrupt file.
   *
   * @param force explicit whole-document replace (import). See `replaceAll`.
   */
  async write(file: DisrecordSettingsFile, opts: { force?: boolean } = {}): Promise<void> {
    if (this.writeLocked && !opts.force) {
      this.logger.error(
        { path: this.path },
        'settings write REFUSED — the file on disk could not be read and would be destroyed. ' +
          'Fix or remove it, or PUT /v1/settings/import to replace it deliberately.',
      )
      throw new SettingsWriteError(
        'the settings file on disk is unreadable and would be destroyed by this write; ' +
          'import a full document to replace it deliberately',
        'locked',
      )
    }
    // Write-then-rename, so a reader never sees a half-written document and a
    // crash mid-write leaves the previous one intact. ⚠️ Not fsync'd: this
    // buys ATOMICITY (no torn file), not durability against power loss, where
    // the rename may be ordered before the data. Deliberate — the cost is a
    // sync on every keystroke-sized save, and the worst case is losing the last
    // change, not a corrupt document.
    const tmp = `${this.path}.tmp`
    try {
      await mkdir(dirname(this.path), { recursive: true })
      await writeFile(tmp, JSON.stringify(file, null, 2), 'utf-8')
      await rename(tmp, this.path)
      // A forced write means the file is now known-good, so ordinary writes can
      // resume — otherwise a successful repair would leave the store locked
      // until the container restarted.
      this.writeLocked = false
    } catch (err) {
      this.logger.error({ err, path: this.path }, 'settings store write FAILED — change did not persist')
      throw new SettingsWriteError('settings could not be written to disk', 'io')
    }
  }
}
