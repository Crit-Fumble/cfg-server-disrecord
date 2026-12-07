/** Who is in the recorded channel, as the capture reads it: its own removal, and the humans still there. */

/**
 * How long after a gateway (re)connect a "we left voice" delta is treated as
 * outage fallout rather than a deliberate kick. Mirrors core-server's
 * `READY_SETTLE_MS` in events-gateway.ts — same hazard, same shape.
 */
export const RECONNECT_SETTLE_MS = 15_000

/**
 * Decide whether a voice-state change means "a human removed this bot from
 * the channel we are recording".
 *
 * Pulled out as a pure function because it is the whole policy: close codes
 * cannot express it. Discord sends 4014 for BOTH a deliberate kick and a
 * dropped gateway session, so keying off the code either fights real kicks or
 * abandons real blips. The bot's own voice state is unambiguous.
 *
 * Returns a human-readable reason, or null when the change is not our removal.
 */
export function classifyOwnRemoval(params: {
  botUserId: string | undefined
  ourChannelId: string
  subjectId: string
  oldChannelId: string | null
  newChannelId: string | null
}): string | null {
  const { botUserId, ourChannelId, subjectId, oldChannelId, newChannelId } = params
  if (!botUserId || subjectId !== botUserId) return null
  // Only a transition OUT of the channel we are recording counts. Joining it,
  // or any change while already elsewhere, is not a removal.
  if (oldChannelId !== ourChannelId || newChannelId === ourChannelId) return null
  return newChannelId === null
    ? 'disconnected from voice by a user'
    : `moved to another voice channel by a user (${newChannelId})`
}

/**
 * The HUMAN occupants of a voice channel, from its member collection.
 *
 * Pulled out as a pure function because it is the whole occupancy rule the
 * end-of-session timers depend on: bots (this one and any other) never count
 * as "someone is still here". A music bot parked in the channel must not keep
 * a recording alive after the last player leaves. Accepts the discord.js
 * `Collection` (a Map subclass) or any iterable of `[id, member]` pairs.
 */
export function humanMemberIds(
  members: Iterable<[string, { user?: { bot?: boolean } | null } | null | undefined]>,
): string[] {
  const ids: string[] = []
  for (const [id, member] of members) {
    if (member?.user?.bot) continue
    ids.push(id)
  }
  return ids
}
