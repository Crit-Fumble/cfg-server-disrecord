/**
 * CoreServerClient — phone-home HTTP client for the CFG-hosted `serve` path.
 *
 * It carries three responsibilities, all CFG-hosted-only:
 *
 *   GET  /api/v1/recording/session-policy/:installationId
 *        Fetched on recording start to seed the consent set + speaker names.
 *
 *   POST /api/v1/recording/transcripts
 *        One POST per finalized utterance; core-server persists + fans out
 *        the live-caption SSE.
 *
 *   POST /api/v1/billing/uptime-tick
 *        Periodic + final CT billing tick.
 *
 *   POST /api/v1/disrecord/deepgram-token
 *        Mints a short-lived Deepgram grant token for platform-mode
 *        transcription (the platform key never enters the container).
 *
 *   POST /api/v1/recording/discord
 *        The worker's Discord REST calls (channel reads, thread and message
 *        posts, speaker webhooks), relayed so core-server rate-limits them with
 *        the rest of the platform's Discord traffic. The gateway, the voice
 *        connection and the MP3 uploads stay direct.
 *
 *   POST /api/v1/recording/ended
 *        Every stop, whoever started it, with the reason (and the recording's
 *        length when post-processing produced one). This is the report
 *        that closes the loop for stops the platform did not issue (a human
 *        disconnecting the bot, an empty channel, the end-prompt button).
 *
 * Blank-slate-boot contract: the client is constructed from the optional
 * {@link CfgHostedConfig}. When that config is `undefined` (no
 * `CORE_SERVER_URL`), every method is a clean, synchronous no-op — it never
 * touches the network. Callers can hold a client unconditionally and not
 * branch on hosted-vs-self-host.
 *
 * Auth: per-session JWT (`coreServerToken`) — scope='disrecord-worker' +
 * installationId claim, HS256, signed with core-server's AUTH_SECRET.
 */

import type { CfgHostedConfig } from '@/config/standalone.js'
import type { Logger } from '@/clients/logger/logger.js'

/**
 * The per-session policy core serves at recording start: the consent set and
 * speaker names, ONLY. The worker reads Deepgram boosts from its own settings
 * store (`src/services/settings/settings-store.ts`), not from the platform. Re-adding
 * operational settings here would rebuild a round-trip that is cut on purpose.
 */
export interface SessionPolicy {
  consentedUserIds: string[]
  speakerNames: Record<string, string>
}

export interface TranscriptPayload {
  speakerId: string
  speakerName: string
  transcript: string
  isRedacted: boolean
  startSec: number
  endSec: number
  words?: Array<{ word: string; start: number; end: number; confidence: number }>
}

export interface BillingTickPayload {
  /**
   * `server_uptime` — recording skill-server container uptime, billed by
   * instance size (the unified server-uptime axis).
   * `transcription` — the optional live-transcription surcharge (platform
   * Deepgram key only).
   */
  resourceType: 'server_uptime' | 'transcription'
  /**
   * Active (non-paused) minutes measured by the worker. The worker sends NO
   * rate — core prices the tick from the session's persisted size (billing
   * is handled only in core projects).
   */
  minutes: number
  label: string
}

/** A minted Deepgram grant token + its TTL. */
export interface DeepgramTokenResult {
  accessToken: string
  expiresIn: number
}

/**
 * Why a recording stopped, as reported home. The platform keys its own
 * bookkeeping off this (which reasons mean "the table is over"), so the set
 * is shared with cfg-core-server's `/api/v1/recording/ended` route.
 */
export type RecordingEndReason =
  | 'control-stop'
  | 'user-button'
  | 'channel-empty'
  | 'scheduled-end'
  | 'event-ended'
  | 'bot-disconnected'
  | 'insufficient-coins'
  | 'shutdown'

/**
 * How long the end report may wait on core. The report is posted from
 * inside the stop pipeline, and core's handler may itself be awaiting THIS
 * worker's stop (a platform-issued stop reports home too) — a bound here is
 * what keeps that from ever becoming a deadlock, whatever core does.
 */
const ENDED_REPORT_TIMEOUT_MS = 10_000

/** Discord's own answer to a relayed call: its HTTP status and JSON body. */
export interface DiscordRelayResult {
  status: number
  body: unknown
}

/**
 * The relay itself refused or failed (not Discord). `reason` is the relay's
 * `error` code (`op_not_allowed`, `invalid_body`, `outside_recording`,
 * `installation_mismatch`, `recording_not_found`, `rate_limited`,
 * `discord_unavailable`, `no_bot`), or `unreachable` when core-server could not
 * be reached.
 */
export class DiscordRelayError extends Error {
  constructor(
    public readonly reason: string,
    public readonly status: number | null,
    /** Seconds from the relay's `Retry-After` on a 429. */
    public readonly retryAfterSec: number | null = null,
  ) {
    super(`Discord relay refused: ${reason}${status ? ` (${status})` : ''}`)
    this.name = 'DiscordRelayError'
  }
}

/** How long a relayed Discord call may take: Discord's own timeout plus the hop. */
const DISCORD_RELAY_TIMEOUT_MS = 15_000

/** Empty policy used both as the no-op return and the unreachable-core fallback. */
const EMPTY_POLICY: SessionPolicy = { consentedUserIds: [], speakerNames: {} }

export class CoreServerClient {
  /**
   * @param cfg  CFG-hosted config, or `undefined` for self-host. When
   *             `undefined`, every method is a no-op.
   */
  constructor(
    private readonly cfg: CfgHostedConfig | undefined,
    private readonly logger?: Logger,
  ) {}

  /** True when this client will actually phone home. */
  get enabled(): boolean {
    return this.cfg != null
  }

  private url(path: string): string {
    return `${this.cfg!.coreServerUrl.replace(/\/$/, '')}${path}`
  }

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.cfg!.coreServerToken}`,
      'content-type': 'application/json',
    }
  }

  /**
   * Fetch the session policy for this installation. Returns an empty policy
   * (no-op) when self-host, and also when core-server is unreachable — a
   * transient core-server failure must not block a recording from starting.
   */
  async fetchSessionPolicy(): Promise<SessionPolicy> {
    if (!this.cfg) return EMPTY_POLICY
    const url = this.url(`/api/v1/recording/session-policy/${encodeURIComponent(this.cfg.installationId)}`)
    try {
      const res = await fetch(url, { method: 'GET', headers: this.headers() })
      if (!res.ok) {
        this.logger?.warn(
          { status: res.status, installationId: this.cfg.installationId },
          'session-policy fetch failed; using defaults',
        )
        return EMPTY_POLICY
      }
      return (await res.json()) as SessionPolicy
    } catch (err) {
      this.logger?.warn({ err }, 'session-policy fetch threw; using defaults')
      return EMPTY_POLICY
    }
  }

  /** POST one finalized transcript event. No-op self-host; best-effort hosted. */
  async postTranscript(payload: TranscriptPayload): Promise<void> {
    if (!this.cfg) return
    const url = this.url('/api/v1/recording/transcripts')
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ installationId: this.cfg.installationId, ...payload }),
      })
      if (!res.ok) {
        this.logger?.warn({ status: res.status, speakerId: payload.speakerId }, 'transcript POST non-2xx')
      }
    } catch (err) {
      this.logger?.warn({ err, speakerId: payload.speakerId }, 'transcript POST threw')
    }
  }

  /**
   * Report the Discord thread this recording created, so core-server can hand
   * it back on the next start and address it directly.
   *
   * Without this the worker was the only holder of the id, so a restart had no
   * way to reuse the thread and made an identically-named duplicate instead.
   *
   * Best-effort, like every other report here: losing it costs thread reuse on
   * the next start, never the recording in progress.
   *
   * `attachmentUploaded` (cs#352) rides the same envelope at deliver time,
   * reporting the fact "the MP3 landed in Discord" so core can suppress its
   * duplicate forum artifact link. The flag is monotonic: it is sent ONLY as
   * the literal `true` and omitted otherwise, so a later plain thread report
   * (e.g. a restart's start-time report) can never reset it core-side.
   */
  async postRecordingThread(
    threadId: string,
    parentChannelId: string | null,
    attachmentUploaded?: boolean,
  ): Promise<void> {
    if (!this.cfg) return
    const url = this.url('/api/v1/recording/thread')
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          installationId: this.cfg.installationId,
          threadId,
          parentChannelId,
          ...(attachmentUploaded === true ? { attachmentUploaded: true } : {}),
        }),
      })
      if (!res.ok) {
        this.logger?.warn({ status: res.status, threadId }, 'recording-thread POST non-2xx')
      }
    } catch (err) {
      this.logger?.warn({ err, threadId }, 'recording-thread POST threw')
    }
  }

  /**
   * Report who is in the recorded voice channel — at session start, and
   * again as late joiners arrive.
   *
   * PRESENCE ONLY. The payload is a list of Discord user ids and nothing
   * else: core resolves each one's consent state from its own persistent
   * records and writes the row. Consent is a legally meaningful artifact
   * and the worker is a lower tier, so it reports the fact it observed
   * ("this person is in the room") and never authors the decision — the
   * same boundary the billing split follows, where the worker meters and
   * core prices.
   *
   * Why it exists: otherwise core's only participant rows for a worker-run
   * session come from people *interacting* with a consent control, so anyone
   * carrying a persistent channel opt-in is recorded while remaining
   * invisible as a participant.
   *
   * Best-effort, like every other report here: a failure costs roster
   * completeness, never the recording in progress.
   */
  async postParticipants(discordUserIds: string[]): Promise<void> {
    if (!this.cfg) return
    const unique = Array.from(new Set(discordUserIds.filter((id) => typeof id === 'string' && id.length > 0)))
    if (unique.length === 0) return
    const url = this.url('/api/v1/recording/participants')
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ installationId: this.cfg.installationId, discordUserIds: unique }),
      })
      if (!res.ok) {
        this.logger?.warn({ status: res.status, count: unique.length }, 'participants POST non-2xx')
      }
    } catch (err) {
      this.logger?.warn({ err, count: unique.length }, 'participants POST threw')
    }
  }

  /**
   * Report that this recording has ended, and why.
   *
   * Sent on EVERY stop — including the ones core issued itself, which core
   * handles idempotently. The report that matters is the one for a stop core
   * did not issue: without it, a human disconnecting the bot ends the worker
   * cleanly and the platform never learns, so the session stays "active" for
   * days and the idle worker holds the guild's recording slot
   * (cfg-core-server#366).
   *
   * Best-effort, like every other report here, and time-bounded (see
   * {@link ENDED_REPORT_TIMEOUT_MS}). A core that predates the route answers
   * 404, which is logged and otherwise ignored — the worker must be safe to
   * ship ahead of the platform half.
   *
   * `durationMs` is the finished recording's length from post-processing
   * (#74); core stores it as `RecordingSession.durationSeconds`, which nothing
   * else writes. It is sent only when it is a real length — a stop that mixed
   * nothing, or failed to, leaves the field off and core keeps the column null.
   * Zero is not a length: `probeDuration` returns 0 when ffprobe fails, and core
   * keeps the first value it is sent, so a 0 would stick forever.
   */
  async postRecordingEnded(reason: RecordingEndReason, durationMs?: number): Promise<void> {
    if (!this.cfg) return
    const url = this.url('/api/v1/recording/ended')
    const body: { installationId: string; reason: RecordingEndReason; durationSeconds?: number } = {
      installationId: this.cfg.installationId,
      reason,
    }
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) {
      body.durationSeconds = durationMs / 1000
    }
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(ENDED_REPORT_TIMEOUT_MS),
      })
      if (res.status === 404) {
        this.logger?.info({ reason }, 'recording-ended report: core has no /recording/ended route (older core) — ignored')
        return
      }
      if (!res.ok) {
        this.logger?.warn({ status: res.status, reason }, 'recording-ended POST non-2xx')
      }
    } catch (err) {
      this.logger?.warn({ err, reason }, 'recording-ended POST threw')
    }
  }

  /**
   * Relay one Discord REST call through core-server. A 200 carries Discord's own
   * `status` and `body`: the caller reads a Discord failure (400 and up) from
   * those. The relay's own refusals throw {@link DiscordRelayError}.
   *
   * Hosted only: a self-host client has no core-server to relay through.
   */
  async relayDiscord(op: string, fields: Record<string, unknown>): Promise<DiscordRelayResult> {
    if (!this.cfg) throw new DiscordRelayError('not_hosted', null)
    const url = this.url('/api/v1/recording/discord')
    let res: Response
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ installationId: this.cfg.installationId, op, ...fields }),
        signal: AbortSignal.timeout(DISCORD_RELAY_TIMEOUT_MS),
      })
    } catch (err) {
      this.logger?.warn({ err, op }, 'discord relay POST threw')
      throw new DiscordRelayError('unreachable', null)
    }
    if (res.status === 200) {
      const answer = (await res.json().catch(() => null)) as Partial<DiscordRelayResult> | null
      if (typeof answer?.status !== 'number') throw new DiscordRelayError('bad_answer', 200)
      return { status: answer.status, body: answer.body ?? null }
    }
    const refusal = (await res.json().catch(() => null)) as { error?: unknown } | null
    const retryAfter = Number(res.headers.get('retry-after'))
    throw new DiscordRelayError(
      typeof refusal?.error === 'string' ? refusal.error : 'unknown',
      res.status,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
    )
  }

  /**
   * Fetch a short-lived Deepgram grant token for platform-mode transcription.
   *
   * Returns `null` when self-host (no `cfg`) or when core-server is
   * unreachable / rejects the request. Callers fall back to record-only on a
   * null — the platform key never enters the container, so there is no other
   * credential to use. Throws nothing: a failure is a graceful null.
   */
  async fetchDeepgramToken(): Promise<DeepgramTokenResult | null> {
    if (!this.cfg) return null
    const url = this.url('/api/v1/disrecord/deepgram-token')
    try {
      // Send a valid empty JSON object so Fastify's body parser doesn't reject
      // the request — `this.headers()` always sets content-type: application/json,
      // and the parser refuses an empty body when that content-type is declared.
      // The route reads nothing off the body (it mints from the JWT claims).
      const res = await fetch(url, { method: 'POST', headers: this.headers(), body: '{}' })
      if (!res.ok) {
        this.logger?.warn({ status: res.status }, 'deepgram-token fetch non-2xx')
        return null
      }
      const body = (await res.json()) as Partial<DeepgramTokenResult>
      if (!body.accessToken) {
        this.logger?.warn('deepgram-token response missing accessToken')
        return null
      }
      return { accessToken: body.accessToken, expiresIn: body.expiresIn ?? 3600 }
    } catch (err) {
      this.logger?.warn({ err }, 'deepgram-token fetch threw')
      return null
    }
  }

  /**
   * POST a billing tick. No-op self-host; best-effort hosted.
   *
   * Returns `{ insufficientCoins }` so a caller (the session-controller's
   * `server_uptime` tick) can gracefully stop the recording when the user runs
   * out of Crit-Coin mid-session (#120). The contract is deliberately
   * conservative: ONLY a genuine HTTP 402 sets `insufficientCoins: true`.
   *
   *   - self-host (`cfg == null`)            ⇒ false (never bill, never stop)
   *   - res.ok (2xx)                         ⇒ false
   *   - res.status === 402                   ⇒ true  (the stop signal)
   *   - any OTHER non-2xx                    ⇒ false (warn-log, best-effort no-op)
   *   - thrown / network error               ⇒ false (warn-log, best-effort no-op)
   *
   * CRITICAL: only a true 402 stops a recording. A transient core-server
   * failure (500, 503, ECONNREFUSED, …) must NOT tear down an in-progress
   * recording — billing is best-effort, but recording integrity is not
   * sacrificed to a flaky meter.
   */
  async postBillingTick(payload: BillingTickPayload): Promise<{ insufficientCoins: boolean }> {
    if (!this.cfg) return { insufficientCoins: false }
    const url = this.url('/api/v1/billing/uptime-tick')
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ installationId: this.cfg.installationId, ...payload }),
      })
      if (res.ok) return { insufficientCoins: false }
      // Any 402 means the user is out of Crit-Coin — parse the body
      // defensively (it may be absent/malformed) but treat the STATUS as
      // authoritative. This is the only branch that stops a recording.
      if (res.status === 402) {
        await res.json().catch(() => undefined)
        this.logger?.warn(
          { status: res.status, resourceType: payload.resourceType, minutes: payload.minutes },
          'billing tick POST 402 — insufficient Crit-Coin',
        )
        return { insufficientCoins: true }
      }
      // Every other non-2xx is a transient/unexpected failure: warn, but keep
      // the recording running (best-effort no-op).
      this.logger?.warn(
        { status: res.status, resourceType: payload.resourceType, minutes: payload.minutes },
        'billing tick POST non-2xx',
      )
      return { insufficientCoins: false }
    } catch (err) {
      this.logger?.warn({ err }, 'billing tick POST threw')
      return { insufficientCoins: false }
    }
  }
}
