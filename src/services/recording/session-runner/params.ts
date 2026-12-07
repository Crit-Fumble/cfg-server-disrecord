/** What a session runner is built from, and the words its parts share. */
import type { Client } from 'discord.js'
import type { DiscordRest } from '@/clients/discord/rest/rest.js'
import type { SettingsStore } from '@/services/settings/settings-store.js'
import type { CoreServerClient } from '@/clients/core-server/core-server.js'
import type { RecordingEndReason } from '@/clients/core-server/payloads.js'
import type { CfgHostedConfig } from '@/config/standalone.js'
import type { OutputSink } from '@/clients/output-sink.js'
import type { Logger } from '@/clients/logger/logger.js'

/** Why a recording stopped. Reported home verbatim — see `RecordingEndReason`. */
export type StopReason = RecordingEndReason

/** Test seam for the lifecycle clocks. Production leaves every field unset. */
export interface LifecycleTimings {
  emptyPromptMs?: number
  emptyEndMs?: number
  promptTimeoutMs?: number
  promptRecheckMs?: number
}

export type SessionStatus = 'starting' | 'recording' | 'paused' | 'stopping' | 'stopped' | 'failed'

/** One recording, as the control API shows it. */
export interface SessionSnapshot {
  recordingId: string
  guildId: string
  voiceChannelId: string
  status: SessionStatus
  startedAt: number
  speakerCount: number
  /** Who has decided what, so an operator can act on a visible id. */
  consent: { consented: string[]; pending: string[]; declined: string[] }
  paused: boolean
  /** Recording lifecycle — for the dashboard / ops, not for control. */
  scheduledEndAt: string | null
  discordEventId: string | null
  humansPresent: number | null
  endPromptPosted: boolean
  stopReason: StopReason | null
}

export interface SessionRunnerParams {
  recordingId: string
  client: Client
  /** The worker's Discord REST calls: through core-server's relay when hosted. */
  rest: DiscordRest
  guildId: string
  voiceChannelId: string
  /** Text channel for the thread + consent prompt. Defaults to voice channel. */
  textChannelId: string
  /** Base of the message links posted in the thread. Absent ⇒ Discord's own. */
  discordWebBase?: string
  /** Whether live transcription is enabled. */
  transcription: boolean
  /**
   * Deepgram credential mode. `platform` mints grant tokens from core-server;
   * `byok` uses `deepgramKey` directly; `disabled` ⇒ record-only.
   */
  deepgramMode: 'platform' | 'byok' | 'disabled'
  /** Static Deepgram key — used only for `deepgramMode='byok'`. */
  deepgramKey: string | null
  deepgramModel: string
  deepgramLanguage: string
  /** Real-time mp3 chunking cadence in minutes (#131). `<= 0` disables it. */
  chunkMinutes: number
  /** Output sink for the finalized mp3 + VTT. */
  sink: OutputSink
  /** Discord user id of the invoker — pre-consented. */
  invokerUserId?: string
  /**
   * Reuse this thread rather than creating one. Set by core-server when the
   * GM picked a thread, or when an earlier recording in the same session
   * already has one — which is what stops a restart producing a duplicate.
   */
  existingThreadId?: string | null
  /**
   * When the platform's calendar says this session ends. Drives the
   * scheduled-end prompt; absent (self-host, or an unscheduled recording)
   * means no such prompt. A time already in the past at start is ignored —
   * people who start recording after the scheduled end are clearly still
   * playing.
   */
  scheduledEndAt?: Date | null
  /**
   * The Discord scheduled event this recording belongs to, when there is
   * one. Informational — surfaced in `describe()` for ops; the worker never
   * calls Discord's events API itself.
   */
  discordEventId?: string | null
  /**
   * Called exactly once, after the stop pipeline has fully completed, with
   * why the recording stopped. The service uses it to drop a self-stopped
   * session from its registry — without it a recording the WORKER ended
   * (bot kicked, channel empty) stayed registered, held the guild slot, and
   * reported `activeRecordings: 1` from an idle process.
   */
  onStopped?: (reason: StopReason) => void
  /** Test seam — see {@link LifecycleTimings}. */
  timings?: LifecycleTimings
  /**
   * CFG-hosted config. Present ⇒ the runner wires billing ticks,
   * consent-sync, and transcript phone-home. Absent ⇒ pure self-host.
   */
  cfg?: CfgHostedConfig
  /**
   * Where SELF-HOST remembers channel-scoped consent, so "Yes, and remember"
   * survives the session. Ignored when `cfg` is present — core owns persistent
   * consent there.
   */
  consentStorePath: string
  /**
   * The container's own guild/channel settings, resolved per recording.
   * READ-ONLY here — the control API owns writes.
   */
  settingsStore: SettingsStore
  /**
   * Phone-home client. Always supplied; it is a no-op client when self-host
   * (see {@link CoreServerClient}). The runner only wires the
   * billing/consent/transcript paths when `cfg` is also present.
   */
  core: CoreServerClient
  logger: Logger
}
