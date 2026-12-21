/**
 * Deepgram Streaming Client — WebSocket connection for real-time transcription.
 *
 * One instance per speaker per transcription session. Accepts raw PCM audio
 * buffers and emits transcript events.
 *
 * The client is constructed with a **token provider** rather than a static
 * key. The provider is called once per `connect()` (i.e. per per-speaker
 * websocket open) and returns the credential to authenticate that websocket:
 *   - platform mode — the provider fetches a fresh short-lived grant token
 *     from core-server (the platform key never enters the container).
 *   - byok mode     — the provider returns the static user-supplied key.
 * A provider that returns `null` aborts the connection (record-only).
 *
 * Usage:
 *   const stream = createDeepgramStream(() => myKeyOrToken, { model: 'nova-3' })
 *   stream.on('transcript', (ev) => logger.info(ev.transcript))
 *   stream.send(pcmBuffer)
 *   await stream.close()
 */

import { EventEmitter } from 'node:events'
import { WebSocket } from 'ws'
import type { DeepgramStreamOptions, DeepgramResult, DeepgramUtteranceEnd, TranscriptEvent } from '@/types/deepgram.js'
import { buildDeepgramUrl, redactDeepgramUrlForLog } from '@/clients/deepgram/url.js'

/**
 * A Deepgram credential plus its `Authorization` scheme. Static API keys
 * authenticate as `Token <key>`; short-lived grant tokens (platform mode)
 * authenticate as `Bearer <token>`.
 */
export interface DeepgramCredential {
  value: string
  scheme: 'Token' | 'Bearer'
}

/**
 * Resolves the credential used to authenticate a Deepgram websocket. Called
 * once per `connect()`. May be async (platform mode mints a grant token over
 * HTTP). Returning `null` means "no credential available" — `connect()`
 * rejects and the speaker isn't transcribed.
 */
export type DeepgramTokenProvider = () => DeepgramCredential | null | Promise<DeepgramCredential | null>

// Deepgram closes idle WebSocket connections after a ~10-12s inactivity
// timeout, so without a keepalive every silence longer than ~10s triggers a
// reconnect, each costing 1-3s of WS handshake on the next utterance before
// audio can resume streaming. See cfg-core-server #63.
//
// 4s gives 6-8s of headroom against the 10-12s timeout, comfortably
// absorbing network jitter. Lower (3s) is also documented by Deepgram
// but felt unnecessarily chatty; 4s is the sweet spot in practice.
const KEEPALIVE_INTERVAL_MS = 4_000

/** Every stream is linear16: two bytes a sample. */
const BYTES_PER_SAMPLE = 2

/**
 * Told the seconds of each audio frame as it goes on the wire, and when that frame was handed to `send()`, which is
 * earlier when it waited for the socket to open. Deepgram bills what it was sent, so this is the meter.
 */
export type AudioSentListener = (seconds: number, arrivedAtMs: number) => void

/**
 * Max bytes of PCM we'll buffer while the WebSocket is still CONNECTING.
 * At 48 kHz × 2 bytes × 1 channel (96 KB/s) this covers 5 seconds of audio —
 * more than enough to absorb a worst-case WebSocket handshake (~500 ms) and
 * still have headroom for slow networks. If a connect takes longer than 5s
 * the oldest buffered frames are dropped to prevent unbounded growth; the
 * speaker loses some early audio but the process stays bounded.
 */
const MAX_CONNECT_BUFFER_BYTES = 480 * 1024

export interface DeepgramStreamEvents {
  transcript: (event: TranscriptEvent) => void
  utteranceEnd: (event: DeepgramUtteranceEnd) => void
  error: (error: Error) => void
  close: (code: number, reason: string) => void
  open: () => void
}

export class DeepgramStreamingClient extends EventEmitter {
  private ws: WebSocket | null = null
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private _closed = false
  private _totalDurationSec = 0
  private readonly signalHandler = () => {
    void this.close()
  }

  /**
   * Audio frames received via `send()` before the WebSocket opens. The
   * caller (`TranscriptionCapability.onSpeakerData`) pushes frames the
   * instant the speaker starts talking, which is typically BEFORE the
   * handshake finishes — ~10–25 frames (200–500 ms) land here. Drained
   * to the socket in the `'open'` handler. Without this buffer, every
   * short utterance at stream-open time loses its leading half-second
   * of audio and Deepgram either fragments or misses the transcript
   * entirely, which is exactly the symptom we hit in the Phase A test
   * pass: "short phrases being lost, long lag after the first line."
   */
  private connectBuffer: Array<{ pcm: Buffer; arrivedAtMs: number }> = []
  private connectBufferBytes = 0

  constructor(
    private readonly tokenProvider: DeepgramTokenProvider,
    private readonly options: DeepgramStreamOptions = {},
    private readonly onAudioSent: AudioSentListener = () => {},
  ) {
    super()
  }

  /**
   * Connect to Deepgram WebSocket. Resolves when the connection is open.
   *
   * The token provider is invoked here, once per connect — platform mode
   * mints a fresh grant token, byok mode returns the static key. A provider
   * that returns `null` (or throws) rejects the connection so the caller can
   * fall back to record-only for that speaker.
   */
  async connect(): Promise<void> {
    if (this._closed) throw new Error('DeepgramStreamingClient is closed')
    if (this.ws) return

    let credential: DeepgramCredential | null
    try {
      credential = await this.tokenProvider()
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err))
    }
    if (!credential) {
      throw new Error('Deepgram token provider returned no credential')
    }

    const url = buildDeepgramUrl(this.options)
    const authHeader = `${credential.scheme} ${credential.value}`

    return new Promise<void>((resolve, reject) => {
      this.ws = new WebSocket(url, { headers: { Authorization: authHeader } })

      this.ws.on('open', () => {
        this.startKeepalive()
        // Drain any frames that arrived while the handshake was in
        // progress. Done BEFORE emitting 'open' / resolving the promise
        // so the caller never sees a moment where `readyState === OPEN`
        // and the connect buffer still has content.
        this.drainConnectBuffer()
        this.emit('open')
        resolve()
      })

      this.ws.on('message', (data: Buffer) => {
        try {
          const msg = JSON.parse(data.toString())
          if (msg.type === 'Results') {
            this.handleResult(msg as DeepgramResult)
          } else if (msg.type === 'UtteranceEnd') {
            this.emit('utteranceEnd', msg as DeepgramUtteranceEnd)
          }
        } catch {
          // Ignore non-JSON messages (keepalive acks, etc.)
        }
      })

      // Capture Deepgram's response body on a failed handshake. The
      // default `ws` library swallows the body — it only surfaces
      // "Unexpected server response: 400", which is useless for
      // debugging which URL parameter Deepgram is rejecting. With
      // `unexpected-response`, we read the body ourselves and attach it
      // to the error before propagating, so the actual Deepgram
      // diagnostic ("model X does not support parameter Y", "invalid
      // value for Z", etc.) lands in our logs.
      this.ws.on('unexpected-response', (_req, res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8').slice(0, 2000)
          const wsErr = new Error(
            `Deepgram handshake rejected (HTTP ${res.statusCode}): ${body || '<empty body>'} | url=${redactDeepgramUrlForLog(url)}`,
          )
          this.stopKeepalive()
          // Mirror the close-without-open lifecycle so callers see a
          // single failure surface (error → reject → emit 'error').
          this.emit('error', wsErr)
          reject(wsErr)
        })
        res.on('error', () => {
          const wsErr = new Error(
            `Deepgram handshake rejected (HTTP ${res.statusCode}): <body read failed> | url=${redactDeepgramUrlForLog(url)}`,
          )
          this.stopKeepalive()
          this.emit('error', wsErr)
          reject(wsErr)
        })
      })

      this.ws.on('error', (err: Error) => {
        this.stopKeepalive()
        this.emit('error', err)
        reject(err)
      })

      this.ws.on('close', (code: number, reason: Buffer) => {
        this.stopKeepalive()
        this.ws = null
        const reasonStr = reason.toString()
        this.emit('close', code, reasonStr)
      })
    })
  }

  /**
   * Send raw PCM audio data to Deepgram.
   *
   * Three-way state machine:
   *   - `_closed`              → drop (caller has torn down the stream).
   *   - WS not yet OPEN        → buffer into `connectBuffer` so early
   *                              frames during the handshake aren't lost.
   *   - WS OPEN                → write directly.
   */
  send(pcmBuffer: Buffer): void {
    if (this._closed) return
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      // CONNECTING (or not yet initialized) — buffer for drain on 'open'.
      // Enforce the byte cap by dropping oldest frames when over budget,
      // so a wedged handshake can't leak memory forever.
      this.connectBuffer.push({ pcm: pcmBuffer, arrivedAtMs: Date.now() })
      this.connectBufferBytes += pcmBuffer.length
      while (this.connectBufferBytes > MAX_CONNECT_BUFFER_BYTES && this.connectBuffer.length > 1) {
        const dropped = this.connectBuffer.shift()!
        this.connectBufferBytes -= dropped.pcm.length
      }
      return
    }
    this.sendAudio(this.ws, pcmBuffer, Date.now())
  }

  /** The one way audio reaches the socket: a frame that is dropped before here was never sent, so it is not metered. */
  private sendAudio(ws: WebSocket, pcmBuffer: Buffer, arrivedAtMs: number): void {
    ws.send(pcmBuffer)
    const bytesPerSecond = (this.options.sampleRate ?? 48_000) * (this.options.channels ?? 1) * BYTES_PER_SAMPLE
    this.onAudioSent(pcmBuffer.length / bytesPerSecond, arrivedAtMs)
  }

  /**
   * Flush everything buffered during connect into the now-open socket.
   * Invoked from the WS `'open'` handler, before the `open` event is
   * emitted to external listeners — by the time anyone sees the stream
   * as open, the backlog is already on the wire.
   */
  private drainConnectBuffer(): void {
    if (this.connectBuffer.length === 0) return
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    const frames = this.connectBuffer
    this.connectBuffer = []
    this.connectBufferBytes = 0
    for (const { pcm, arrivedAtMs } of frames) {
      this.sendAudio(this.ws, pcm, arrivedAtMs)
    }
  }

  /** Gracefully close the connection. Sends CloseStream message first. */
  async close(): Promise<void> {
    if (this._closed) return
    this._closed = true
    this.stopKeepalive()

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      // Deepgram expects a JSON close message to flush final results
      this.ws.send(JSON.stringify({ type: 'CloseStream' }))
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          this.ws?.terminate()
          resolve()
        }, 3_000)
        this.ws!.on('close', () => {
          clearTimeout(timeout)
          resolve()
        })
      })
    }

    this.ws = null
  }

  /** Flush pending transcription results without closing the connection. */
  finalize(): void {
    if (this._closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.ws.send(JSON.stringify({ type: 'Finalize' }))
  }

  get closed(): boolean {
    return this._closed
  }

  get totalDurationSec(): number {
    return this._totalDurationSec
  }

  private handleResult(result: DeepgramResult): void {
    const alt = result.channel?.alternatives?.[0]
    if (!alt || !alt.transcript) return

    this._totalDurationSec = result.start + result.duration

    const event: TranscriptEvent = {
      transcript: alt.transcript,
      confidence: alt.confidence,
      isFinal: result.is_final,
      speechFinal: result.speech_final,
      durationSec: this._totalDurationSec,
      words: alt.words,
    }
    this.emit('transcript', event)
  }

  private startKeepalive(): void {
    this.keepaliveTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'KeepAlive' }))
      }
    }, KEEPALIVE_INTERVAL_MS)
    this.keepaliveTimer.unref()
    process.on('SIGINT', this.signalHandler)
    process.on('SIGTERM', this.signalHandler)
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
    process.off('SIGINT', this.signalHandler)
    process.off('SIGTERM', this.signalHandler)
  }
}

/**
 * Create a new Deepgram streaming client. One per speaker per session. The
 * `tokenProvider` resolves the credential at connect time — see
 * `buildDeepgramTokenProvider`.
 */
export function createDeepgramStream(
  tokenProvider: DeepgramTokenProvider,
  options?: DeepgramStreamOptions,
  onAudioSent?: AudioSentListener,
): DeepgramStreamingClient {
  return new DeepgramStreamingClient(tokenProvider, options, onAudioSent)
}
