/** The Deepgram Live WebSocket address a stream opens, built from its options. */
import type { DeepgramStreamOptions } from '@/types/deepgram.js'

const DEEPGRAM_WS_URL = 'wss://api.deepgram.com/v1/listen'

/**
 * Strip any credential-shaped params before logging the URL. The current
 * code path doesn't put the key in the URL (we use the Authorization
 * header), but a future caller might, and this is defense-in-depth.
 */
export function redactDeepgramUrlForLog(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.searchParams.has('access_token')) parsed.searchParams.set('access_token', '[redacted]')
    if (parsed.searchParams.has('token')) parsed.searchParams.set('token', '[redacted]')
    return parsed.toString()
  } catch {
    return '[unparseable-url]'
  }
}

/** Nova-3 refuses the `keywords` parameter with a 400 on the handshake; the older models take it. */
function takesKeywords(options: DeepgramStreamOptions): boolean {
  return (options.model ?? 'nova-3') !== 'nova-3'
}

/**
 * The `keyterm` phrases a stream opened with these options asks for, which Deepgram charges for by the minute. On
 * Nova-3 the `keywords` are folded in with their `:boost` suffix stripped, since a keyterm takes no weight
 * (https://developers.deepgram.com/docs/keyterm). Blanks are dropped (an empty `keyterm=` is a 400 too) and so are
 * repeats, whatever their case.
 */
export function keytermsOf(options: Pick<DeepgramStreamOptions, 'model' | 'keywords' | 'keyterms'>): string[] {
  const fromKeywords = takesKeywords(options) ? [] : (options.keywords ?? []).map((kw) => kw.replace(/:\d+$/, ''))
  const byName = new Map<string, string>()
  for (const term of [...fromKeywords, ...(options.keyterms ?? [])].map((raw) => raw.trim())) {
    if (term && !byName.has(term.toLowerCase())) byName.set(term.toLowerCase(), term)
  }
  return [...byName.values()]
}

/**
 * Build the Deepgram Live WebSocket URL from a caller's options. Pure — no
 * network, no side effects. Exported so unit tests can lock in the
 * auto-force rules (notably `interim_results=true` when `utterance_end_ms`
 * is set, which otherwise causes a 400 on the WebSocket handshake).
 */
export function buildDeepgramUrl(options: DeepgramStreamOptions = {}): string {
  // Deepgram requires interim_results=true whenever utterance_end_ms is
  // set — the UtteranceEnd message is only delivered on interim-result
  // channels, and sending the combo with interim_results=false returns
  // HTTP 400 on the WebSocket handshake. Auto-force it here so callers
  // can't accidentally break the streaming connection by omitting the
  // flag. Caller-visible behavior is unchanged: TranscriptionCapability
  // only acts on `isFinal` results, so the extra interim events are
  // dropped on arrival.
  const wantsUtteranceEnd = options.utteranceEndMs != null
  const interimResults = wantsUtteranceEnd ? true : (options.interimResults ?? false)

  const params = new URLSearchParams({
    model: options.model ?? 'nova-3',
    language: options.language ?? 'en',
    encoding: options.encoding ?? 'linear16',
    sample_rate: String(options.sampleRate ?? 48_000),
    channels: String(options.channels ?? 1),
    punctuate: String(options.punctuate ?? true),
    interim_results: String(interimResults),
    // Out of Deepgram's Model Improvement Program: an opted-out request's audio is kept only while it is
    // processed. The platform's privacy policy promises this; no caller may turn it off.
    mip_opt_out: 'true',
  })

  if (options.smartFormat) params.set('smart_format', 'true')
  if (wantsUtteranceEnd) params.set('utterance_end_ms', String(options.utteranceEndMs))
  if (options.endpointing === false) {
    params.set('endpointing', 'false')
  } else if (options.endpointing != null) {
    params.set('endpointing', String(options.endpointing))
  }
  for (const kw of takesKeywords(options) ? (options.keywords ?? []) : []) params.append('keywords', kw)
  for (const term of keytermsOf(options)) params.append('keyterm', term)
  if (options.vadEvents) params.set('vad_events', 'true')

  return `${DEEPGRAM_WS_URL}?${params}`
}
