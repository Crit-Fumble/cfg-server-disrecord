import type { DiscordRest } from '@/clients/discord/rest/rest.js'
import type { Logger } from '@/clients/logger/logger.js'

export interface ConsentThreadParams {
  recordingId: string
  rest: DiscordRest
  /** The recording's private thread, when it already exists at the start. */
  threadId: string | null
  logger: Logger
}

/**
 * The recording thread as consent sees it: who has been added to it, and what waits for it while it is being created.
 */
export class ConsentThread {
  private threadId: string | null

  /**
   * True once the controller has told us a recording thread WILL be created
   * (via {@link expect}) but `threadId` isn't wired in yet — the
   * thread-creation window. A consent prompt that fires in this window is
   * QUEUED ({@link pendingPrompts}) rather than posted to the parent
   * channel, then flushed into the thread by {@link set}. Distinguishes
   * "the thread is coming, just not set yet" (queue) from "this session has
   * genuinely no thread" (parent-channel fallback). Cleared once the thread is
   * set, or when thread creation is reported as failed (`set(null)`).
   */
  private expected = false

  /**
   * User ids whose consent prompt fired during the thread-creation window
   * (thread expected, not yet set). Flushed INTO the thread by
   * {@link set} so an early speaker's prompt never leaks to the
   * parent channel. Order-preserving + deduped (re-queue is a no-op).
   */
  private readonly pendingPrompts = new Set<string>()

  /**
   * User ids we've already attempted to add to the recording thread —
   * gates repeat `members.add` calls, since `noteSpeaker` fires on every
   * speaking event, not just the first.
   *
   * Recorded on ATTEMPT, not on success: a member-add failure is almost
   * always permanent (user left the guild, bot lost ManageThreads), so
   * retrying it once per utterance would spend rate limit to no purpose.
   * Failures are logged; the consent prompt's parent-channel fallback is
   * what keeps such a user reachable.
   */
  private readonly membersAdded = new Set<string>()

  /**
   * Thread-adds requested during the thread-creation window (thread
   * expected, id not yet wired in). Flushed by {@link set},
   * mirroring {@link pendingPrompts} — a user who joins in that
   * window must not be silently dropped from the thread just because
   * they arrived before it existed.
   */
  private readonly pendingMembers = new Set<string>()

  constructor(private readonly params: ConsentThreadParams) {
    this.threadId = params.threadId
  }

  /** The thread's id, once there is one. */
  get id(): string | null {
    return this.threadId
  }

  /**
   * Add a user to the (private) recording thread so they can see the live
   * transcript, the consent buttons, and the final mp3. Idempotent and
   * best-effort — `members.add` succeeds for an existing member, and a
   * failure never changes consent state or aborts the caller.
   *
   * During the thread-creation window the request is queued rather than
   * dropped; {@link set} flushes it. With no thread at all (self-host,
   * or creation failed) there is nothing to join and this is a no-op — the
   * artifact lives in the parent channel those sessions already use.
   */
  async ensureMember(userId: string): Promise<void> {
    if (this.membersAdded.has(userId)) return
    if (!this.threadId) {
      if (this.expected) this.pendingMembers.add(userId)
      return
    }
    this.membersAdded.add(userId)
    try {
      await this.params.rest.addThreadMember(this.threadId, userId)
    } catch (err) {
      this.params.logger.warn(
        { err, userId, threadId: this.threadId, recordingId: this.params.recordingId },
        'failed to add participant to recording thread',
      )
    }
  }

  /**
   * Record users as already in the thread so {@link ensureMember}
   * doesn't re-add them. Used for the members `createRecordingThread`
   * invited at creation — it added them directly, without going through
   * this manager.
   */
  markMembers(ids: Iterable<string>): void {
    for (const id of ids) this.membersAdded.add(id)
  }

  /**
   * Ensure a set of users are in the thread. Used on the thread-REUSE path
   * (stop/restart within a session), where `createRecordingThread` never
   * runs — so anyone who joined the call between the stop and the restart
   * would otherwise never be added to the thread they're being recorded in.
   */
  addMembers(ids: Iterable<string>): void {
    for (const id of ids) void this.ensureMember(id)
  }

  /**
   * A recording thread IS being created but isn't wired in yet. Call this
   * BEFORE the voice listeners go live (which can trigger a consent prompt)
   * and BEFORE {@link set} resolves. While this is set and `threadId` is
   * still null, a consent prompt is QUEUED for the thread instead of leaking
   * to the parent channel; {@link set} hands the queue back. Without this
   * flag a null-thread prompt falls back to the parent channel as before (the
   * genuine no-thread case).
   */
  expect(): void {
    this.expected = true
  }

  /** Queue a prompt in the thread-creation window. False outside it: the prompt posts now. */
  queuePrompt(userId: string): boolean {
    if (this.threadId || !this.expected) return false
    this.pendingPrompts.add(userId)
    return true
  }

  /**
   * Late-binding setter for the recording thread. The thread is created
   * AFTER the manager constructor runs (the controller needs the manager
   * first so it can build the recording session), so the thread id is
   * wired in once thread creation resolves. All subsequent prompts +
   * announcements target the thread when it's set.
   *
   * Resolves the thread-creation window opened by {@link expect}:
   *   - non-null id  → wire the thread, flush queued thread-adds into it, and
   *                    hand back the queued prompts to post INTO it.
   *   - null id      → thread creation failed; the window is over, so the
   *                    queued prompts go to the PARENT channel (the genuine
   *                    no-thread fallback) and the expectation clears.
   *
   * Returns the queued prompts' user ids, in order, for the caller to re-issue.
   */
  set(threadId: string | null): string[] {
    this.threadId = threadId
    this.expected = false
    // Flush queued thread-adds FIRST, so a queued prompt lands in a thread
    // its recipient can already see. With `threadId === null` there is no
    // thread to join — clear the queue rather than leaving it to grow.
    const queuedMembers = Array.from(this.pendingMembers)
    this.pendingMembers.clear()
    if (threadId) {
      for (const userId of queuedMembers) void this.ensureMember(userId)
    }
    const queued = Array.from(this.pendingPrompts)
    this.pendingPrompts.clear()
    return queued
  }
}
