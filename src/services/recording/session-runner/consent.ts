/** One recording's consent: who said yes, remembered in self-host and bridged to core when CFG-hosted. */
import { ConsentManager } from '@/services/consent/consent-manager/consent-manager.js'
import { ConsentSync } from '@/services/consent/consent-sync.js'
import { FileConsentStore, type ConsentStore } from '@/clients/consent-store.js'
import type { SessionRunnerParams } from '@/services/recording/session-runner/params.js'

export class SessionConsent {
  /** The in-Discord consent buttons, and the capture gate they open. */
  readonly manager: ConsentManager
  /**
   * SELF-HOST ONLY channel-scoped consent memory. Null when CFG-hosted, where core owns persistent consent — two
   * writers would need reconciling, so exactly one is ever constructed. Same split as {@link sync}.
   */
  private readonly store: ConsentStore | null = null
  /** CFG-hosted consent bridge — only constructed when `cfg` is present. */
  private sync: ConsentSync | null = null

  constructor(private readonly p: SessionRunnerParams) {
    this.manager = new ConsentManager({
      recordingId: p.recordingId,
      // CFG-hosted ⇒ installationId (Prisma RecordingSession.id, the FK core-server's handleConsentButton upserts
      // against). Self-host ⇒ local recordingId — there is no core-server, the container's own gateway handler picks
      // the click up.
      buttonKey: p.cfg?.installationId ?? p.recordingId,
      client: p.client,
      rest: p.rest,
      textChannelId: p.textChannelId,
      // Split-channel sessions mirror consent prompts into the voice channel's chat with a link to the thread (dr#4).
      voiceChannelId: p.voiceChannelId,
      // threadId is wired by the thread's open() via setThreadId once createRecordingThread resolves — consent prompts
      // then target the thread (with the user added on demand) and fall back to textChannelId on any failure.
      initialConsented: p.invokerUserId ? [p.invokerUserId] : [],
      logger: p.logger,
    })

    // Self-host: remember channel-scoped decisions across sessions, which is what the "Yes, and remember" button has
    // always claimed to do. The manager decides WHAT is worth remembering (core's rule, mirrored); this only writes it
    // down. Never wired CFG-hosted — core's handleConsentButton is the writer there.
    if (!p.cfg) {
      const store = new FileConsentStore({ path: p.consentStorePath, logger: p.logger })
      this.store = store
      this.manager.onPersistentDecision((userId, status) => {
        void store.set(p.guildId, p.voiceChannelId, userId, status)
      })
    }
  }

  /** Apply the decisions people already made, so they are not prompted again this session. */
  async seed(): Promise<void> {
    const { p } = this
    // ── CFG-hosted: pre-fetch the session policy ────────────────────────────
    // The seeded consent list only — auto-consent for the invoker plus anyone who pre-consented via the Activity /
    // channel settings.
    if (p.cfg) {
      const policy = await p.core.fetchSessionPolicy()
      for (const userId of policy.consentedUserIds) {
        this.manager.applyConsent(userId)
      }
      p.logger.info({ consented: policy.consentedUserIds.length }, 'consent seeded from session policy')
    } else if (this.store) {
      // ── Self-host: the local store IS the session policy ──────────────────
      // Same job as the CFG-hosted branch above — apply the decisions people have already made for this channel so they
      // aren't re-prompted every session. Without it "Yes, and remember" remembered nothing, because core's webhook
      // (the only writer) does not exist here.
      try {
        const stored = await this.store.load(p.guildId, p.voiceChannelId)
        for (const [userId, status] of stored) {
          if (status === 'opted-in') this.manager.applyConsent(userId)
          else this.manager.applyDecline(userId)
        }
        p.logger.info({ stored: stored.size }, 'consent seeded from local store')
      } catch (err) {
        // Never fail a recording over remembered preferences — everyone just gets prompted, which is the pre-store
        // behaviour.
        p.logger.warn({ err }, 'local consent seed failed — every speaker will be prompted')
      }
    }
  }

  /**
   * Ready consent for a join that comes before the thread exists:
   *
   *   1. Seed members-at-start as `seen`/`pending` so `noteSpeaker` (fired by
   *      the speaking/voiceStateUpdate listeners join() registers) is a no-op
   *      for them — no per-member prompt; their surface is the 3-button row
   *      on the thread's announcement. This is local (no Discord calls), so it
   *      runs BEFORE join() to fully pre-empt the double-prompt path.
   *   2. Tell the consent manager a thread IS coming (`expectThread`). Any
   *      consent prompt that fires in the join→setThreadId window is then
   *      QUEUED (not leaked to the parent channel) and flushed into the
   *      thread once the thread's open() calls `setThreadId`.
   */
  async prepareForJoin(memberIds: string[]): Promise<void> {
    await this.manager.promptInitial(memberIds)
    this.manager.expectThread()
  }

  /**
   * CFG-hosted: wire the consent-sync for LATE pushed updates from core-server (Activity toggle, mid-session Discord
   * button click). The initial seed is {@link seed}'s.
   */
  bridge(): void {
    if (this.p.cfg) this.sync = new ConsentSync({ consent: this.manager, core: this.p.core, logger: this.p.logger })
  }

  /**
   * Apply a consent update pushed over the control API.
   *
   * Drives the ConsentManager directly. Routing this solely through `sync` would make the endpoint a silent no-op in
   * self-host mode, where that bridge is never constructed: the push would return 204, the capture gate never open, and
   * the session record zero bytes with no error (#7). Both apply methods are idempotent, so the CFG-hosted bridge below
   * can safely re-apply the same update on its way to core-server bookkeeping.
   */
  push(userId: string, consented: boolean, remember = false): void {
    // Route through the SAME rule the Discord buttons use, rather than poking the gate directly. Applying alone would
    // make every API decision this-session-only — declines included, which must always persist so someone who said no
    // is not asked again next week.
    //
    // Self-host: the persistent-decision listener the constructor wires writes the store. CFG-hosted: no listener is
    // wired (core owns RecordingConsent), so this emits to nobody and the push is a plain apply.
    this.manager.applyExternalDecision(userId, consented, remember)
    this.sync?.applyPushedUpdate(userId, consented)
  }

  /** Who has decided what, so an operator can act on a NAME they can see instead of hand-typing a snowflake. */
  decisions(): { consented: string[]; pending: string[]; declined: string[] } {
    return {
      consented: [...this.manager.consentedIds()],
      pending: [...this.manager.pendingIds()],
      declined: [...this.manager.declinedIds()],
    }
  }
}
