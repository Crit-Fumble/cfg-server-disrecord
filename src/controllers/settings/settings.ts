import type { SettingsStore } from '@/services/settings/settings-store.js'
import { SettingsWriteError } from '@/clients/settings-file.js'
import { parseSettingsFile, pickChannelSettings } from '@/utils/settings-document.js'
import type { AccessGrant } from '@/types/settings.js'
import type { Logger } from '@/clients/logger/logger.js'

/** What the settings use cases act on: the container's own settings document. */
export interface SettingsDeps {
  store: SettingsStore
  logger: Logger
}

/**
 * A write that never reached disk: `locked` when the file on disk is unreadable and refuses to be overwritten, `io`
 * when the write itself failed (disk full, read-only mount).
 */
export type WriteFailed = { kind: 'write-failed'; reason: 'locked' | 'io'; message: string }

/** Run a store write; a SettingsWriteError becomes its outcome, anything else throws. */
async function persisted(deps: SettingsDeps, write: () => Promise<void>): Promise<WriteFailed | null> {
  try {
    await write()
    return null
  } catch (err) {
    if (!(err instanceof SettingsWriteError)) throw err
    deps.logger.error({ err, reason: err.reason }, 'settings write rejected')
    return { kind: 'write-failed', reason: err.reason, message: err.message }
  }
}

export async function listWorlds(deps: SettingsDeps) {
  const file = await deps.store.load()
  return { worlds: file.worlds }
}

/** One guild's world, or undefined when nothing is configured for it. */
export function readWorld(deps: SettingsDeps, guildId: string) {
  return deps.store.world(guildId)
}

/**
 * A channel's settings: `effective` is what a recording there uses, `override` only what the channel sets itself. The
 * settings UI needs both: showing the resolved value in an input would make every inherited field look set, and
 * saving the form would freeze the inheritance.
 */
export async function readScene(deps: SettingsDeps, guildId: string, channelId: string) {
  const world = await deps.store.world(guildId)
  return {
    effective: await deps.store.effective(guildId, channelId),
    override: world?.scenes?.[channelId] ?? {},
  }
}

export async function readGrants(deps: SettingsDeps, guildId: string) {
  const world = await deps.store.world(guildId)
  return { grants: world?.grants ?? [] }
}

/** The whole document. It carries no credential and no platform id (see utils/settings-document.ts), so it is safe to hand over. */
export function exportSettings(deps: SettingsDeps) {
  return deps.store.load()
}

/** Replace a world's defaults with the known fields of `body`: an unknown key never reaches disk. */
export async function setWorldDefaults(deps: SettingsDeps, guildId: string, body: unknown) {
  const settings = pickChannelSettings(body)
  const failed = await persisted(deps, () => deps.store.setWorldDefaults(guildId, settings))
  if (failed) return failed
  deps.logger.info({ guildId, fields: Object.keys(settings) }, 'world defaults updated')
  return { kind: 'saved' as const, defaults: settings }
}

/** Replace one channel's override with the known fields of `body`. */
export async function setScene(deps: SettingsDeps, guildId: string, channelId: string, body: unknown) {
  const settings = pickChannelSettings(body)
  const failed = await persisted(deps, () => deps.store.setScene(guildId, channelId, settings))
  if (failed) return failed
  deps.logger.info({ guildId, channelId, fields: Object.keys(settings) }, 'scene settings updated')
  return { kind: 'saved' as const, effective: await deps.store.effective(guildId, channelId), override: settings }
}

/** Clear one channel's override, so it inherits the world's defaults again. */
export async function clearScene(deps: SettingsDeps, guildId: string, channelId: string) {
  const failed = await persisted(deps, () => deps.store.clearScene(guildId, channelId))
  if (failed) return failed
  deps.logger.info({ guildId, channelId }, 'scene settings cleared — inherits world defaults')
  return { kind: 'cleared' as const }
}

/** Replace a world's access grants. The store normalizes them: a malformed entry is dropped, not stored. */
export async function replaceGrants(deps: SettingsDeps, guildId: string, grants: unknown[]) {
  const failed = await persisted(deps, () => deps.store.setGrants(guildId, grants as AccessGrant[]))
  if (failed) return failed
  const world = await deps.store.world(guildId)
  deps.logger.info({ guildId, count: world?.grants?.length ?? 0 }, 'access grants replaced')
  return { kind: 'saved' as const, grants: world?.grants ?? [] }
}

/**
 * Replace the whole document with an uploaded one, the least trusted input the container takes. Unknown keys,
 * non-snowflake ids and malformed grants are dropped rather than refused, so a partly hand-edited file still imports
 * what it got right.
 */
export async function importSettings(deps: SettingsDeps, document: object) {
  const parsed = parseSettingsFile(document)
  const failed = await persisted(deps, () => deps.store.replaceAll(parsed))
  if (failed) return failed
  const worldCount = Object.keys(parsed.worlds).length
  deps.logger.info({ worlds: worldCount }, 'settings document imported')
  return { kind: 'imported' as const, worlds: worldCount }
}
