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
  // Nova-3 does not support the `keywords` parameter — it requires
  // `keyterm` (singular, repeated) instead. Sending `keywords` with
  // `model=nova-3` causes Deepgram to reject the WebSocket handshake
  // with HTTP 400, which silently bricks transcription for every
  // campaign-bound session (composeTranscriptionKeywords always
  // produces single-word boosts in the `keywords` channel for TTRPG-style
  // proper-noun sets). For Nova-3 we fold any `keywords` into the
  // keyterm list with the `:boost` suffix stripped — Nova-3's keyterm
  // boost is fixed at the API level and doesn't honor per-term weights.
  //
  // See https://developers.deepgram.com/docs/keyterm and
  // https://developers.deepgram.com/docs/keywords (which calls out the
  // Nova-3 exclusion explicitly).
  const model = options.model ?? 'nova-3'
  const isNova3 = model === 'nova-3'
  const collectedKeyterms: string[] = []
  for (const kw of options.keywords ?? []) {
    if (isNova3) {
      // Strip the `:boost` suffix (last :digits) and trim. Empty entries
      // are dropped so an accidental trailing comma in the keyword list
      // doesn't produce an empty `keyterm=` that Deepgram will also
      // reject as 400.
      const bare = kw.replace(/:\d+$/, '').trim()
      if (bare) collectedKeyterms.push(bare)
    } else {
      params.append('keywords', kw)
    }
  }
  for (const kt of options.keyterms ?? []) {
    const trimmed = kt.trim()
    if (trimmed) collectedKeyterms.push(trimmed)
  }
  // Dedupe case-insensitively before emitting so the URL stays compact
  // and Deepgram doesn't see duplicate boosts (no functional issue, but
  // wasted bytes on long campaign sets).
  const seen = new Set<string>()
  for (const term of collectedKeyterms) {
    const key = term.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    params.append('keyterm', term)
  }
  if (options.vadEvents) params.set('vad_events', 'true')

  return `${DEEPGRAM_WS_URL}?${params}`
}
