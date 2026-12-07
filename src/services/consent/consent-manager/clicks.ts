import { MessageFlags, type Client, type Interaction } from 'discord.js'
import type { Logger } from '@/clients/logger/logger.js'

/** What a consent button asks for. */
export type ConsentAction = 'consent' | 'decline'

export interface ConsentClicksParams {
  recordingId: string
  /** Matches the `custom_id` suffix of this recording's buttons. */
  buttonKey: string
  /** Only for the `interactionCreate` listener: the replies answer the interaction itself. */
  client: Client
  logger: Logger
  /** Open or close the clicker's audio gate for this session. */
  apply: (userId: string, action: ConsentAction) => void
  /** Keep the click past this session, by the rule the manager holds. */
  persist: (userId: string, action: ConsentAction, remember: boolean) => void
}

/** Clicks on this recording's consent buttons, which reach a self-hosted worker through its own gateway. */
export class ConsentClicks {
  /** Bound interaction handler — retained so it can be detached on stop(). */
  private readonly interactionHandler: (interaction: Interaction) => void

  constructor(private readonly params: ConsentClicksParams) {
    this.interactionHandler = (interaction) => this.onInteraction(interaction)
    params.client.on('interactionCreate', this.interactionHandler)
  }

  /** Detach the interaction listener. Call at session stop. */
  stop(): void {
    this.params.client.off('interactionCreate', this.interactionHandler)
  }

  private onInteraction(interaction: Interaction): void {
    if (!interaction.isButton()) return
    const [action, key] = interaction.customId.split(':')
    if (key !== this.params.buttonKey) return
    // `consent_remember` grants audio for THIS session exactly like `consent`
    // — but the two differ in what OUTLIVES the session, so the distinction is
    // carried through rather than collapsed here. CFG-hosted persists it in
    // core (`handleConsentButton`); self-host persists it via the
    // persistent-decision listener. Flattening it at this line would make
    // "Yes, and remember" do nothing at all in self-host.
    const remember = action === 'consent_remember'
    const normalized = remember ? 'consent' : action
    if (normalized !== 'consent' && normalized !== 'decline') return
    void this.handleConsentInteraction(interaction, normalized as ConsentAction, remember)
  }

  /**
   * Defer the interaction reply FIRST (Discord's 3s ACK window is easy
   * to miss when applyConsent's downstream work — opening a Deepgram
   * stream, emitting a [redacted] placeholder — drags the event loop).
   * Then do the work, then editReply with the result. The user always
   * sees a real confirmation instead of Discord's generic "Something
   * went wrong" ephemeral.
   */
  private async handleConsentInteraction(
    interaction: Interaction,
    action: ConsentAction,
    remember = false,
  ): Promise<void> {
    if (!interaction.isButton()) return
    const { recordingId, logger } = this.params
    const userId = interaction.user.id
    logger.info(
      { recordingId, userId, action },
      'consent button clicked — deferring reply',
    )

    // Ephemeral defer. Microsecond-fast, ack's Discord well within the 3s
    // window even if the bot is under load.
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    } catch (err) {
      logger.warn({ err, userId, recordingId }, 'consent deferReply failed')
      // Without a successful ack the user sees "Something went wrong".
      // Still apply the consent state so audio gating is correct even if
      // the user got no confirmation.
      this.params.apply(userId, action)
      this.params.persist(userId, action, remember)
      return
    }

    try {
      this.params.apply(userId, action)
      logger.info({ recordingId, userId }, action === 'consent' ? 'consent applied (allow)' : 'consent applied (decline)')
      this.params.persist(userId, action, remember)
    } catch (err) {
      logger.error({ err, userId, recordingId }, 'applyConsent threw')
    }

    try {
      await interaction.editReply({
        content:
          action === 'consent'
            ? '✅ You are now being recorded.'
            : '❌ Your audio will not be recorded.',
      })
    } catch (err) {
      logger.warn({ err, userId, recordingId }, 'consent editReply failed')
    }
  }
}
