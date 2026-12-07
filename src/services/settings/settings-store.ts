/**
 * DisRecord settings — the container's own record of how it should behave.
 *
 * ## Why this lives here and not in the platform database
 *
 * A skill server should remember the data it needs to FUNCTION. Per-channel
 * keywords, transcription defaults and thread targets are operational config:
 * the container is the only thing that acts on them, so keeping them in
 * core-server's Postgres bloated the platform DB and made core load-bearing
 * for a surface that should stand alone. Self-host had no equivalent at all —
 * one global env config and nothing per channel.
 *
 * The shape follows the house pattern rather than inventing one. FoundryVTT's
 * world config lives on the installation's volume and core reads it straight
 * off disk with the container stopped (`foundry-worlds.ts` in cfg-core-server),
 * and the platform states the rule in schema for `InstallationResource`:
 * "Filesystem always wins on conflict" — DB rows are a cache the next sync
 * rebuilds from disk. This file is DisRecord's equivalent of `world.json`.
 *
 * ## Foundry-shaped domain model (owner decision)
 *
 *   Discord guild         ≈ Foundry world
 *   Discord voice channel ≈ Foundry scene
 *
 * A scene inherits its world's defaults field-by-field and overrides what it
 * names. See {@link effectiveSettings}.
 *
 */

import { SettingsFile } from '@/clients/settings-file.js'
import {
  assertSnowflake,
  effectiveSettings,
  isEmptyWorld,
  parseSettingsFile,
  pickChannelSettings,
  pickGrants,
} from '@/utils/settings-document.js'
import type { AccessGrant, ChannelSettings, DisrecordSettingsFile, GuildWorld } from '@/types/settings.js'
import type { Logger } from '@/clients/logger/logger.js'

export interface SettingsStore {
  /** The whole document. */
  load(): Promise<DisrecordSettingsFile>
  /** One guild's world, or undefined when nothing is configured for it. */
  world(guildId: string): Promise<GuildWorld | undefined>
  /** What actually applies to a voice channel — scene over world defaults. */
  effective(guildId: string, voiceChannelId: string): Promise<ChannelSettings>
  /** Replace a world's defaults. */
  setWorldDefaults(guildId: string, defaults: ChannelSettings): Promise<void>
  /** Replace one scene's override. */
  setScene(guildId: string, voiceChannelId: string, settings: ChannelSettings): Promise<void>
  /** Clear one scene's override so it inherits the world's defaults. */
  clearScene(guildId: string, voiceChannelId: string): Promise<void>
  /** Replace a world's access grants wholesale. */
  setGrants(guildId: string, grants: AccessGrant[]): Promise<void>
  /** Replace the entire document — the upload path. */
  replaceAll(file: DisrecordSettingsFile): Promise<void>
}

/** The settings store over its file: each change is a read-modify-write of one world, one change at a time. */
export class FileSettingsStore implements SettingsStore {
  private readonly file: SettingsFile

  constructor(params: { path: string; logger: Logger }) {
    this.file = new SettingsFile(params)
  }

  async load(): Promise<DisrecordSettingsFile> {
    return this.file.read()
  }

  async world(guildId: string): Promise<GuildWorld | undefined> {
    return (await this.file.read()).worlds[guildId]
  }

  async effective(guildId: string, voiceChannelId: string): Promise<ChannelSettings> {
    return effectiveSettings(await this.world(guildId), voiceChannelId)
  }

  async setWorldDefaults(guildId: string, defaults: ChannelSettings): Promise<void> {
    return this.mutate(guildId, (world) => {
      world.defaults = pickChannelSettings(defaults)
    })
  }

  async setScene(guildId: string, voiceChannelId: string, settings: ChannelSettings): Promise<void> {
    assertSnowflake(voiceChannelId, 'voiceChannelId')
    return this.mutate(guildId, (world) => {
      world.scenes[voiceChannelId] = pickChannelSettings(settings)
    })
  }

  async clearScene(guildId: string, voiceChannelId: string): Promise<void> {
    assertSnowflake(voiceChannelId, 'voiceChannelId')
    return this.mutate(guildId, (world) => {
      delete world.scenes[voiceChannelId]
    })
  }

  async setGrants(guildId: string, grants: AccessGrant[]): Promise<void> {
    return this.mutate(guildId, (world) => {
      const picked = pickGrants(grants)
      if (picked.length > 0) world.grants = picked
      else delete world.grants
    })
  }

  async replaceAll(file: DisrecordSettingsFile): Promise<void> {
    return this.file.enqueue(async () => {
      // Normalize rather than trusting the caller — this is the upload path.
      //
      // `force` deliberately: an import is the operator saying "replace
      // everything with this", which is the documented way to RECOVER from an
      // unreadable file. Blocking it would leave someone whose file got
      // truncated with no route back except deleting it by hand. A partial
      // mutation is a different thing entirely and stays guarded.
      await this.file.write(parseSettingsFile(file), { force: true })
    })
  }

  /**
   * Read-modify-write one world, serialized against every other mutation.
   *
   * ⚠️ Ids are validated here because the READ path discards non-snowflake
   * keys (`parseSettingsFile`). Without this, a write with a malformed id would
   * succeed, land on disk, and then vanish on the next read — a silent
   * write-then-lose. The routes validate too; this is what stops a direct
   * caller hitting it.
   */
  private mutate(guildId: string, apply: (world: GuildWorld) => void): Promise<void> {
    assertSnowflake(guildId, 'guildId')
    return this.file.enqueue(async () => {
      const file = await this.file.read()
      const world = file.worlds[guildId] ?? {
        defaults: Object.create(null) as ChannelSettings,
        scenes: Object.create(null) as Record<string, ChannelSettings>,
      }
      apply(world)
      // Don't leave an empty shell behind. Without this, DELETE-ing a scene on
      // an unconfigured guild would CREATE that guild's world — the resource the
      // request removed from would spring into existence, and `GET /v1/worlds/:id`
      // would flip from 404 to 200 by virtue of a delete.
      if (isEmptyWorld(world)) delete file.worlds[guildId]
      else file.worlds[guildId] = world
      await this.file.write(file)
    })
  }
}
