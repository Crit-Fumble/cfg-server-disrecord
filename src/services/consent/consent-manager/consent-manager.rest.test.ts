/**
 * ConsentManager → DiscordRest (cs#943). Every Discord call the manager makes
 * (add a thread member, post a prompt) goes through the `rest` it is given,
 * so a hosted recording reaches Discord through core-server's relay. The
 * client is only listened on, for button clicks.
 *
 * The other consent tests run the manager over `DirectDiscordRest`; here `rest`
 * is a fake, so what is pinned is what the manager asks of it.
 */

import { ConsentManager } from '@/services/consent/consent-manager/consent-manager.js'

const VOICE = 'voice-111'
const TEXT = 'text-222'
const THREAD = 'thread-333'

function makeLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(function (this: unknown) {
      return this
    }),
  }
}

function makeHarness() {
  const rest = {
    addThreadMember: jest.fn(async () => undefined),
    postMessage: jest.fn(async (channelId: string, _body?: unknown) => `msg-${channelId}`),
  }
  // No `channels`: a manager that fetched a channel itself would throw.
  const client = { on: jest.fn(), off: jest.fn() }
  const logger = makeLogger()
  const make = (extra: { voiceChannelId?: string; threadId?: string | null } = {}) =>
    new ConsentManager({
      recordingId: 'rec-1',
      buttonKey: 'rec-1',
      client: client as never,
      rest: rest as never,
      textChannelId: TEXT,
      threadId: THREAD,
      logger: logger as never,
      ...extra,
    })
  return { rest, client, logger, make }
}

function flush() {
  return new Promise((r) => setTimeout(r, 0))
}

/** The channels the manager posted to, in order. */
function postedTo(rest: ReturnType<typeof makeHarness>['rest']): string[] {
  return rest.postMessage.mock.calls.map((c) => c[0])
}

/** The `custom_id` of each button in a posted body: only plain Discord JSON has them. */
function buttonIds(body: unknown): string[] {
  const rows = (body as { components?: Array<{ components?: Array<{ custom_id?: string }> }> }).components ?? []
  return rows.flatMap((row) => (row.components ?? []).map((b) => b.custom_id ?? ''))
}

const BUTTON_IDS = ['consent_remember:rec-1', 'consent:rec-1', 'decline:rec-1']

describe('ConsentManager — calls go through DiscordRest', () => {
  it('adds a late joiner to the thread, then posts their prompt there', async () => {
    const h = makeHarness()
    h.make().noteSpeaker('late-user')
    await flush()

    expect(h.rest.addThreadMember).toHaveBeenCalledWith(THREAD, 'late-user')
    expect(h.rest.postMessage).toHaveBeenCalledTimes(1)
    const [channelId, body] = h.rest.postMessage.mock.calls[0] as unknown as [string, { content: string }]
    expect(channelId).toBe(THREAD)
    expect(body.content).toContain('<@late-user>')
  })

  it('sends the three buttons as plain Discord JSON, not as builders', async () => {
    const h = makeHarness()
    h.make().noteSpeaker('late-user')
    await flush()

    const [, body] = h.rest.postMessage.mock.calls[0] as unknown as [string, { components: Array<{ type: number }> }]
    expect(body.components).toHaveLength(1)
    expect(body.components[0].type).toBe(1)
    expect(buttonIds(body)).toEqual(BUTTON_IDS)
  })

  it('falls back to the parent channel when the thread post fails', async () => {
    const h = makeHarness()
    h.rest.postMessage.mockImplementationOnce(async () => {
      throw new Error('Missing Access')
    })
    h.make().noteSpeaker('late-user')
    await flush()

    expect(postedTo(h.rest)).toEqual([THREAD, TEXT])
    expect(buttonIds(h.rest.postMessage.mock.calls[1][1])).toEqual(BUTTON_IDS)
    expect(h.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'late-user', threadId: THREAD }),
      expect.stringContaining('falling back to parent channel'),
    )
  })

  it('still tries the thread when the member add fails, and logs the failure', async () => {
    const h = makeHarness()
    h.rest.addThreadMember.mockRejectedValueOnce(new Error('Unknown Member'))
    h.make().noteSpeaker('late-user')
    await flush()

    expect(h.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'late-user' }),
      'failed to add participant to recording thread',
    )
    expect(postedTo(h.rest)).toEqual([THREAD])
  })

  it('declines a user it cannot prompt anywhere', async () => {
    const h = makeHarness()
    h.rest.postMessage.mockRejectedValue(new Error('Missing Access'))
    const mgr = h.make()
    mgr.noteSpeaker('late-user')
    await flush()

    expect(postedTo(h.rest)).toEqual([THREAD, TEXT])
    expect(mgr.isConsented('late-user')).toBe(false)
    expect(h.logger.error).toHaveBeenCalledWith(expect.objectContaining({ userId: 'late-user' }), 'consent prompt failed')
  })

  it('mirrors the prompt into the voice channel of a split-channel session', async () => {
    const h = makeHarness()
    h.make({ voiceChannelId: VOICE }).noteSpeaker('late-user')
    await flush()

    expect(postedTo(h.rest)).toEqual([THREAD, VOICE])
    expect(buttonIds(h.rest.postMessage.mock.calls[1][1])).toEqual(BUTTON_IDS)
    const [, body] = h.rest.postMessage.mock.calls[1] as unknown as [string, { content: string }]
    expect(body.content).toContain(`<#${THREAD}>`)
  })

  it('posts the session-start announcement through rest and returns its id', async () => {
    const h = makeHarness()
    const id = await h.make().postSessionStart('invoker', THREAD, true, ['m1'])

    expect(id).toBe(`msg-${THREAD}`)
    expect(postedTo(h.rest)).toEqual([THREAD])
    expect(buttonIds(h.rest.postMessage.mock.calls[0][1])).toEqual(BUTTON_IDS)
    const [, body] = h.rest.postMessage.mock.calls[0] as unknown as [string, { content: string }]
    expect(body.content).toContain('<@invoker> <@m1>')
  })

  it('posts the session-start announcement to the parent channel when there is no thread', async () => {
    const h = makeHarness()
    await h.make({ threadId: null }).postSessionStart('invoker', null, false)

    expect(postedTo(h.rest)).toEqual([TEXT])
  })

  it('returns null when the session-start announcement cannot be posted', async () => {
    const h = makeHarness()
    h.rest.postMessage.mockRejectedValue(new Error('Missing Access'))
    const id = await h.make().postSessionStart('invoker', THREAD, false)

    expect(id).toBeNull()
    expect(postedTo(h.rest)).toEqual([THREAD])
    expect(h.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ target: THREAD }), 'session-start announcement failed')
  })
})
