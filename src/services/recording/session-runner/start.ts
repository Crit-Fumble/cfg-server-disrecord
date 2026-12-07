/** The start's steps: each builds or reads one thing for the runner and answers it. */
import type { Client } from 'discord.js'
import { ConsentManager } from '@/services/consent/consent-manager.js'
import { FileConsentStore, type ConsentStore } from '@/clients/consent-store.js'
import type { ChannelSettings } from '@/services/settings/settings-store.js'
import { createRecordingThread } from '@/services/discord/thread-poster.js'
import { readVoiceChannel } from '@/clients/discord/voice-channel.js'
import { reportParticipants, reportThread } from '@/services/recording/session-runner/reports.js'
import type { SessionRunnerParams } from '@/services/recording/session-runner/params.js'

/**
 * The consent manager for this recording and, in self-host, the store that remembers channel-scoped decisions across
 * sessions.
 */
export function openConsent(p: SessionRunnerParams): { consent: ConsentManager; consentStore: ConsentStore | null } {
  const consent = new ConsentManager({
    recordingId: p.recordingId,
    // CFG-hosted ⇒ installationId (Prisma RecordingSession.id, the FK
    // core-server's handleConsentButton upserts against). Self-host ⇒
    // local recordingId — there is no core-server, the container's
    // own gateway handler picks the click up.
    buttonKey: p.cfg?.installationId ?? p.recordingId,
    client: p.client,
    rest: p.rest,
    textChannelId: p.textChannelId,
    // Split-channel sessions mirror consent prompts into the voice
    // channel's chat with a link to the thread (dr#4).
    voiceChannelId: p.voiceChannelId,
    // threadId is wired by openThread via setThreadId once createRecordingThread
    // resolves — consent prompts then target the thread (with the user
    // added on demand) and fall back to textChannelId on any failure.
    initialConsented: p.invokerUserId ? [p.invokerUserId] : [],
    logger: p.logger,
  })

  // Self-host: remember channel-scoped decisions across sessions, which is
  // what the "Yes, and remember" button has always claimed to do. The
  // manager decides WHAT is worth remembering (core's rule, mirrored); this
  // only writes it down. Never wired CFG-hosted — core's handleConsentButton
  // is the writer there.
  let consentStore: ConsentStore | null = null
  if (!p.cfg) {
    const store = new FileConsentStore({ path: p.consentStorePath, logger: p.logger })
    consentStore = store
    consent.onPersistentDecision((userId, status) => {
      void store.set(p.guildId, p.voiceChannelId, userId, status)
    })
  }
  return { consent, consentStore }
}

/** The container's OWN settings for this channel: the scene's over the world defaults, field by field. */
export async function readChannelSettings(p: SessionRunnerParams): Promise<ChannelSettings> {
  // This is the ONLY source of
  // Deepgram keywords/keyterms — the session policy
  // carries the consent set and nothing operational. Without boosts the
  // model misses player names ("Keyway" instead of "Keawe"), monster names,
  // jargon, etc.; hosted installations get the file written by core (the
  // `/data/disrecord` bind), self-hosters edit it via dashboard/control API.
  let channelSettings: ChannelSettings = {}
  try {
    channelSettings = await p.settingsStore.effective(p.guildId, p.voiceChannelId)
  } catch (err) {
    // Never fail a recording over configuration — fall back to whatever the
    // platform (or env) supplies, which is exactly the pre-settings behaviour.
    p.logger.warn({ err }, 'settings lookup failed — falling back to session policy / env defaults')
  }
  // Once per start, before the voice join, so a start that fails there still
  // says what it read. Counts only: keywords and keyterms hold player names.
  const { keywords, keyterms, threadNameTemplate } = channelSettings
  p.logger.info(
    { guildId: p.guildId, keywords: keywords?.length ?? 0, keyterms: keyterms?.length ?? 0, threadNameTemplate: Boolean(threadNameTemplate) },
    'channel settings resolved',
  )
  return channelSettings
}

/** Apply the decisions people already made, so they are not prompted again this session. */
export async function seedConsent(
  p: SessionRunnerParams,
  consent: ConsentManager,
  consentStore: ConsentStore | null,
): Promise<void> {
  // ── CFG-hosted: pre-fetch the session policy ────────────────────────────
  // The seeded consent list only — auto-consent for the invoker plus anyone
  // who pre-consented via the Activity / channel settings.
  if (p.cfg) {
    const policy = await p.core.fetchSessionPolicy()
    for (const userId of policy.consentedUserIds) {
      consent.applyConsent(userId)
    }
    p.logger.info({ consented: policy.consentedUserIds.length }, 'consent seeded from session policy')
  } else if (consentStore) {
    // ── Self-host: the local store IS the session policy ──────────────────
    // Same job as the CFG-hosted branch above — apply the decisions people
    // have already made for this channel so they aren't re-prompted every
    // session. Without it "Yes, and remember" remembered nothing, because
    // core's webhook (the only writer) does not exist here.
    try {
      const stored = await consentStore.load(p.guildId, p.voiceChannelId)
      for (const [userId, status] of stored) {
        if (status === 'opted-in') consent.applyConsent(userId)
        else consent.applyDecline(userId)
      }
      p.logger.info({ stored: stored.size }, 'consent seeded from local store')
    } catch (err) {
      // Never fail a recording over remembered preferences — everyone just
      // gets prompted, which is the pre-store behaviour.
      p.logger.warn({ err }, 'local consent seed failed — every speaker will be prompted')
    }
  }
}

/** Who is in the voice channel, the bot aside. */
export async function voiceMemberIds(client: Client, voiceChannelId: string): Promise<string[]> {
  const channel = await readVoiceChannel(client, voiceChannelId)
  return channel ? Array.from(channel.members.keys()).filter((id) => id !== client.user?.id) : []
}

/**
 * Make or reuse the recording's private thread. Only the invoker and the current voice members are added, so the
 * recording and its transcripts are visible only to people who were in the call; captions stream into it, and at stop
 * the mp3 is attached to it. Best-effort: null when creation fails, and the consent manager then flushes any queued
 * prompts to the parent channel (the genuine no-thread fallback) and `deliver` refuses to post the mp3.
 */
export async function openThread(
  p: SessionRunnerParams,
  consent: ConsentManager,
  memberIds: string[],
  threadNameTemplate: string | undefined,
): Promise<string | null> {
  const voiceChannelName = (await readVoiceChannel(p.client, p.voiceChannelId))?.name || p.voiceChannelId
  const threadMembers = Array.from(new Set([p.invokerUserId, ...memberIds].filter((id): id is string => !!id)))
  let threadId: string | null
  if (p.existingThreadId) {
    // Reuse. Creating unconditionally is what produced duplicate threads
    // with identical names on every stop/restart within a session.
    threadId = p.existingThreadId
    p.logger.info({ recordingId: p.recordingId, threadId }, 'reusing existing recording thread')
  } else {
    threadId = await createRecordingThread(
      p.rest,
      p.textChannelId,
      voiceChannelName,
      p.transcription,
      threadMembers,
      p.logger,
      // The operator's own template, when they set one. Absent keeps the
      // built-in `<voice> - <date> - <kind>`.
      threadNameTemplate,
    )
    // Report it home so core-server can hand it back on the next start (and
    // address the thread itself). No-op in self-host.
    if (threadId) void reportThread(p, threadId, p.textChannelId)
  }
  // Wire the thread id into the consent manager. This ALSO flushes any
  // prompts that the voice listeners queued during the join→now window:
  // into the thread when non-null, or to the parent channel when thread
  // creation failed (null) — the genuine no-thread fallback.
  consent.setThreadId(threadId)

  // Reconcile thread membership for the members we already know about.
  // Two different jobs depending on how we got the thread:
  //   - fresh thread → `createRecordingThread` already invited them, so
  //     just record that, or the manager re-adds every one of them.
  //   - REUSED thread → nothing invited anyone this start. Anyone who
  //     joined the call between the previous stop and now is in the room
  //     but not in the thread, so add them for real.
  if (p.existingThreadId) consent.addThreadMembers(threadMembers)
  else consent.markThreadMembers(threadMembers)

  // Same list, other half of the fix: everyone in the room at start goes on
  // core's participant roster. Late joiners are added as they arrive, via
  // VoiceCapture's onParticipant.
  reportParticipants(p, threadMembers)
  return threadId
}
