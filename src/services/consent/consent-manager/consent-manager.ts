/**
 * ConsentManager — in-Discord button consent flow for the standalone
 * recording container.
 *
 * When a recording starts, the invoker (or everyone in voice) is prompted via
 * Discord buttons; a late joiner who starts speaking is prompted on the spot.
 * The manager holds the consented `Set` and notifies listeners (PcmCapture +
 * RecordingSession) when it changes so a mid-session `Allow` opens that
 * speaker's stream immediately.
 *
 * Consent semantics — opt-out by default: a user who never clicks ends up
 * NOT consented, so their audio is dropped and their captions redacted.
 *
 * No database here: session consent lives in process memory for the
 * session's life, and a decision that should outlive it goes to
 * {@link ConsentManager.onPersistentDecision} (self-host) or to core
 * (CFG-hosted).
 */

import type { Client } from 'discord.js'
import type { DiscordRest } from '@/clients/discord/rest/rest.js'
import type { Logger } from '@/clients/logger/logger.js'
import type { PersistentConsentStatus } from '@/clients/consent-store.js'
import { ConsentThread } from '@/services/consent/consent-manager/consent-thread.js'
import { ConsentPrompts } from '@/services/consent/consent-manager/prompts.js'
import { ConsentClicks, type ConsentAction } from '@/services/consent/consent-manager/clicks.js'

type ConsentListener = (userId: string) => void
/** A decision that should outlive the session — see {@link ConsentManager.onPersistentDecision}. */
type PersistentDecisionListener = (userId: string, status: PersistentConsentStatus) => void

export interface ConsentManagerParams {
  recordingId: string
  /**
   * Stable id encoded into the button `custom_id` so the right consent
   * handler picks up the click. In CFG-hosted mode this MUST be the
   * `installationId` (== Prisma `RecordingSession.id`) — Discord routes
   * the interaction to core-server's webhook, whose `handleConsentButton`
   * upserts `RecordingConsent` with this as the FK. A nanoid (the
   * container's local recordingId) trips the FK and Discord shows
   * "Something went wrong." In self-host mode there is no DB, no
   * webhook — the container's gateway handler is the only listener,
   * and the local recordingId works there.
   */
  buttonKey: string
  /** Only for the `interactionCreate` listener: every Discord call goes through `rest`. */
  client: Client
  /** Adds thread members and posts the prompts, through core-server when hosted. */
  rest: DiscordRest
  /**
   * Parent text channel — used as a fallback target for consent prompts
   * when the thread doesn't exist or the user can't be added to it.
   */
  textChannelId: string
  /**
   * The recording's private thread. When set, consent prompts post HERE
   * (with the late joiner first added to the thread so they can see +
   * click the buttons). Keeps the parent channel quiet and groups every
   * recording artifact — captions, mp3, consent prompts, start
   * announcement — inside the same thread.
   */
  threadId?: string | null
  /**
   * The voice channel being recorded. When set AND it differs from
   * `textChannelId` (a split-channel session), every consent prompt is
   * mirrored into the voice channel's own chat with a link over to the
   * recording thread — a late joiner is looking at the voice channel, not
   * at whatever channel hosts the transcript (dr#4). Same buttons, so they
   * can decide right where they are. Single-channel sessions and self-host
   * callers that don't wire this keep the single-prompt flow.
   */
  voiceChannelId?: string | null
  /** User IDs pre-consented at start (e.g. the invoker). */
  initialConsented?: Iterable<string>
  logger: Logger
}

export class ConsentManager {
  private readonly logger: Logger
  /** The recording thread: who was added to it, and what waits for it while it is created. */
  private readonly thread: ConsentThread
  /** The session-start announcement and each late joiner's prompt. */
  private readonly prompts: ConsentPrompts
  /** The button clicks, through this worker's own gateway. */
  private readonly clicks: ConsentClicks

  private readonly consented = new Set<string>()
  private readonly declined = new Set<string>()
  private readonly pending = new Set<string>()
  /** Speakers we've already seen — gates duplicate late-joiner prompts. */
  private readonly seen = new Set<string>()

  private readonly consentListeners: ConsentListener[] = []
  private readonly declineListeners: ConsentListener[] = []
  private readonly persistentDecisionListeners: PersistentDecisionListener[] = []

  constructor(params: ConsentManagerParams) {
    const { recordingId, buttonKey, rest, logger } = params
    this.logger = logger
    this.thread = new ConsentThread({ recordingId, rest, threadId: params.threadId ?? null, logger })
    this.prompts = new ConsentPrompts({
      recordingId,
      buttonKey,
      rest,
      textChannelId: params.textChannelId,
      voiceChannelId: params.voiceChannelId ?? null,
      thread: this.thread,
      logger,
      unreachable: (userId) => {
        this.pending.delete(userId)
        this.declined.add(userId)
      },
    })
    for (const id of params.initialConsented ?? []) {
      this.consented.add(id)
      this.seen.add(id)
    }
    this.clicks = new ConsentClicks({
      recordingId,
      buttonKey,
      client: params.client,
      logger,
      apply: (userId, action) => (action === 'consent' ? this.applyConsent(userId) : this.applyDecline(userId)),
      persist: (userId, action, remember) => this.emitPersistentDecision(userId, action, remember),
    })
  }

  /** True when the user has consented and their audio may be captured. */
  isConsented(userId: string): boolean {
    return this.consented.has(userId)
  }

  /** Snapshot of consented user IDs. */
  consentedIds(): Set<string> {
    return new Set(this.consented)
  }

  /**
   * Who is still undecided, and who said no.
   *
   * Surfaced so an operator can see WHO to act on. Without it the dashboard
   * could only report a speaker count and ask for a raw snowflake typed by
   * hand, which is the kind of surface nobody uses under time pressure.
   */
  pendingIds(): Set<string> {
    return new Set(this.pending)
  }

  declinedIds(): Set<string> {
    return new Set(this.declined)
  }

  /**
   * Apply a decision that came from somewhere other than the Discord buttons —
   * the control API, and the dashboard on top of it.
   *
   * ⚠️ This exists because `applyConsent`/`applyDecline` alone are NOT the
   * whole act. They open or close the audio gate for THIS session and nothing
   * more, so every decision made through the API was silently this-session-
   * only — including declines, which are supposed to persist unconditionally
   * so someone who has said no is not asked again next week. That is the same
   * shape as the "Yes, and remember" button doing nothing, one path over.
   *
   * Routes through the identical rule the buttons use ({@link
   * emitPersistentDecision}), so the two paths cannot drift: decline always
   * persists; consent persists only when `remember` is set.
   */
  applyExternalDecision(userId: string, consented: boolean, remember = false): void {
    if (consented) this.applyConsent(userId)
    else this.applyDecline(userId)
    this.emitPersistentDecision(userId, consented ? 'consent' : 'decline', remember)
  }

  /** Register a callback fired when a user transitions to consented. */
  onConsent(listener: ConsentListener): void {
    this.consentListeners.push(listener)
  }

  /** Register a callback fired when a user transitions to declined. */
  onDecline(listener: ConsentListener): void {
    this.declineListeners.push(listener)
  }

  /**
   * Register a callback for a decision that should OUTLIVE this session —
   * i.e. one that belongs in a channel-scoped consent record.
   *
   * ⚠️ Wire this in SELF-HOST ONLY. CFG-hosted persists the same decision in
   * core via `handleConsentButton`, and two writers would need reconciling.
   */
  onPersistentDecision(listener: PersistentDecisionListener): void {
    this.persistentDecisionListeners.push(listener)
  }

  /**
   * Decide whether a click is worth remembering, then fan it out.
   *
   * The rule is core's `handleConsentButton`, copied deliberately rather than
   * re-derived — a self-hoster and a CFG user reading the same button label
   * must get the same behaviour:
   *
   *   - decline                → ALWAYS persists opt-out (don't re-prompt someone
   *                              who has said no)
   *   - consent + remember     → persists opt-in
   *   - consent, this time only → persists NOTHING; they get re-prompted
   */
  private emitPersistentDecision(userId: string, action: ConsentAction, remember: boolean): void {
    const consented = action === 'consent'
    if (consented && !remember) return
    const status: PersistentConsentStatus = consented ? 'opted-in' : 'opted-out'
    for (const fn of this.persistentDecisionListeners) {
      try {
        fn(userId, status)
      } catch (err) {
        this.logger.warn({ err, userId, status }, 'persistent-decision listener threw')
      }
    }
  }

  /**
   * Mark a set of users as "pending" — no prompt fires when they speak.
   * Used to pre-seed everyone in voice at start so the initial prompt
   * doesn't get double-posted via the late-joiner path.
   */
  markPending(ids: Iterable<string>): void {
    for (const id of ids) {
      if (this.consented.has(id) || this.declined.has(id)) continue
      this.pending.add(id)
      this.seen.add(id)
    }
  }

  /**
   * Note a participant from a voice-state / speaking event — they are in
   * the recorded call right now. Two independent consequences, in order:
   *
   *   1. THREAD MEMBERSHIP, unconditionally. Being in the room is the key
   *      to the room's artifact. Session-start members are added by
   *      `createRecordingThread`; this is the equivalent for anyone who
   *      arrives later, and it is deliberately NOT gated on consent state.
   *   2. A consent prompt, only when they have no decision yet.
   *
   * ⚠️ Step 1 must stay ABOVE the `seen` gate, and must not be a side effect
   * of prompting (the prompt's own thread post): the one class of user who is never
   * prompted — a holder of a persistent channel-level opt-in — would never
   * be added. `ConsentSync.seedFromPolicy` applies `applyConsent` for every
   * such user at session start (whether or not they are even in the call),
   * which marks them `seen` + `consented`, so behind the gate a mid-session
   * join returns at the first line and they silently lose access to the
   * transcript and mp3 of a session they were recorded in — the most
   * cooperative users locked out.
   *
   * Idempotent at both steps.
   */
  noteSpeaker(userId: string): void {
    void this.thread.ensureMember(userId)
    if (this.seen.has(userId)) return
    this.seen.add(userId)
    if (this.consented.has(userId) || this.declined.has(userId) || this.pending.has(userId)) return
    this.pending.add(userId)
    void this.prompts.request(userId)
  }

  /** Record users as already in the thread: the members thread creation invited itself. */
  markThreadMembers(ids: Iterable<string>): void {
    this.thread.markMembers(ids)
  }

  /** Ensure users are in a reused thread: anyone who joined between a stop and the restart. */
  addThreadMembers(ids: Iterable<string>): void {
    this.thread.addMembers(ids)
  }

  /**
   * A recording thread IS being created but isn't wired in yet: prompts and thread-adds queue for it instead of
   * leaking to the parent channel. Call BEFORE the voice listeners go live and before {@link setThreadId}.
   */
  expectThread(): void {
    this.thread.expect()
  }

  /**
   * Wire in the recording thread once its creation resolves, and re-issue each prompt queued for it: in the thread,
   * or in the parent channel when creation failed (`null`). See {@link ConsentThread.set}.
   */
  setThreadId(threadId: string | null): void {
    const queued = this.thread.set(threadId)
    // Re-issue each queued prompt now that the thread destination is known.
    // With a thread it posts in-thread; without one (creation failed) it
    // takes the parent-channel fallback — the same path a no-thread session
    // always took. `request` is idempotent at the gate via `seen`,
    // but these ids were only ADDED to `pending` (never sent), so re-issuing
    // is the first real send.
    for (const userId of queued) void this.prompts.request(userId)
  }

  /** Post the session-start announcement with the consent buttons. See {@link ConsentPrompts.postSessionStart}. */
  postSessionStart(
    invokerUserId: string | null,
    threadId: string | null,
    transcription: boolean,
    memberIds: string[] = [],
  ): Promise<string | null> {
    return this.prompts.postSessionStart(invokerUserId, threadId, transcription, memberIds)
  }

  /**
   * Mark every voice member at session start as "seen" so the late-
   * joiner path (`noteSpeaker`) doesn't fire a duplicate per-member
   * prompt the first time they speak. The actual consent prompt for
   * these users is the 3-button row embedded on the session-start
   * announcement posted by {@link postSessionStart}; no per-member
   * fan-out is needed.
   *
   * Late joiners who weren't in voice at start (and therefore aren't
   * in this set) still get their own prompt via `noteSpeaker` the
   * first time they speak.
   */
  async promptInitial(memberIds: string[]): Promise<void> {
    // Seed `seen` for every member-at-start (pre-consented or not) so
    // noteSpeaker is a no-op for them. The 3-button row on the
    // session-start announcement is their consent prompt; we don't want
    // a duplicate per-member prompt the first time they speak.
    for (const id of memberIds) {
      this.seen.add(id)
      if (!this.consented.has(id) && !this.declined.has(id)) this.pending.add(id)
    }
  }

  /** Detach the interaction listener. Call at session stop. */
  stop(): void {
    this.clicks.stop()
  }

  /**
   * Mark a user consented. Idempotent — a repeat call is a no-op and fires
   * no listeners. Public so two consent sources (Discord buttons + the
   * CFG-hosted consent-sync) can both feed this manager without either
   * needing to know about the other.
   */
  applyConsent(userId: string): void {
    this.pending.delete(userId)
    this.declined.delete(userId)
    if (this.consented.has(userId)) return
    this.consented.add(userId)
    this.seen.add(userId)
    for (const fn of this.consentListeners) {
      try {
        fn(userId)
      } catch (err) {
        this.logger.warn({ err, userId }, 'consent listener threw')
      }
    }
  }

  /**
   * Mark a user declined. Idempotent — a repeat call is a no-op and fires
   * no listeners. Public for the same two-source reason as {@link applyConsent}.
   */
  applyDecline(userId: string): void {
    this.pending.delete(userId)
    this.consented.delete(userId)
    if (this.declined.has(userId)) return
    this.declined.add(userId)
    this.seen.add(userId)
    for (const fn of this.declineListeners) {
      try {
        fn(userId)
      } catch (err) {
        this.logger.warn({ err, userId }, 'decline listener threw')
      }
    }
  }
}
