import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PcmCapture } from '@/services/recording/pcm-capture.js'
import { PCM_BYTES_PER_MS } from '@/utils/pcm-silence-pad.js'
import type { ConsentManager } from '@/services/consent/consent-manager/consent-manager.js'
import type { Logger } from '@/clients/logger/logger.js'

const consent = { isConsented: () => true, onConsent: () => {}, onDecline: () => {} } as unknown as ConsentManager
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger
const FRAME = Buffer.alloc(20 * PCM_BYTES_PER_MS, 1)

describe('PcmCapture.timelineStartMs', () => {
  let tempDir: string
  let clock: jest.SpyInstance<number, []>
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pcm-capture-'))
    clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
  })
  afterEach(async () => {
    clock.mockRestore()
    await rm(tempDir, { recursive: true, force: true })
  })
  const capture = () => new PcmCapture({ recordingId: 'r', tempDir, consent, logger })

  it('is when the first audio arrived', () => {
    const pcm = capture()
    pcm.onSpeakerData('u1', FRAME)
    clock.mockReturnValue(1_005_000)
    expect(pcm.timelineStartMs()).toBe(1_000_000)
  })

  it('leads the audio with silence when a caption asked for it first', async () => {
    const pcm = capture()
    expect(pcm.timelineStartMs()).toBe(1_000_000)
    clock.mockReturnValue(1_003_000)
    pcm.onSpeakerData('u1', FRAME)
    await pcm.onSessionStop()

    const [path] = pcm.getResult().speakerFiles.get('u1')!
    const written = await waitForBytes(path, 3_020 * PCM_BYTES_PER_MS)
    expect(written.subarray(0, 3_000 * PCM_BYTES_PER_MS).every((byte) => byte === 0)).toBe(true)
    expect(written.subarray(3_000 * PCM_BYTES_PER_MS)).toEqual(FRAME)
  })
})

/** The file once it holds `bytes`: the stop ends each stream and does not wait for its last write. */
async function waitForBytes(path: string, bytes: number): Promise<Buffer> {
  for (let i = 0; i < 100; i++) {
    const file = await readFile(path).catch(() => Buffer.alloc(0))
    if (file.length >= bytes) return file
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`${path} never reached ${bytes} bytes`)
}
