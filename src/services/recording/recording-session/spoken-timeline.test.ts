import { SpokenTimeline } from '@/services/recording/recording-session/spoken-timeline.js'

const FRAME_SEC = 0.02
const word = (start: number, end: number) => ({ word: 'w', start, end, confidence: 0.9 })

/** Someone talks from `fromMs` for `seconds`, one 20 ms frame at a time, as Discord sends it. */
function speak(timeline: SpokenTimeline, fromMs: number, seconds: number): void {
  for (let i = 0; i < Math.round(seconds / FRAME_SEC); i++) timeline.sent(FRAME_SEC, fromMs + i * 20)
}

describe('SpokenTimeline', () => {
  it('places words by the burst of speech they were in, however long the silences were', () => {
    const timeline = new SpokenTimeline()
    speak(timeline, 10_000, 2)
    speak(timeline, 60_000, 3)

    const first = timeline.spanOf([word(0.5, 1.5)])!
    expect(first.startMs).toBeCloseTo(10_500)
    expect(first.endMs).toBeCloseTo(11_500)
    const second = timeline.spanOf([word(2.5, 3), word(3, 4)])!
    expect(second.startMs).toBeCloseTo(60_500)
    expect(second.endMs).toBeCloseTo(62_000)
  })

  it('starts a line that spans a pause in the first burst and ends it in the last', () => {
    const timeline = new SpokenTimeline()
    speak(timeline, 0, 1)
    speak(timeline, 2_000, 1)

    const span = timeline.spanOf([word(0.2, 0.8), word(1.1, 1.6)])!
    expect(span.startMs).toBeCloseTo(200)
    expect(span.endMs).toBeCloseTo(2_600)
  })

  it('keeps a word whose edge spills over a pause on its own side of it', () => {
    const timeline = new SpokenTimeline()
    speak(timeline, 0, 1)
    speak(timeline, 30_000, 1)

    expect(timeline.spanOf([word(0.5, 1.05)])!.endMs).toBeCloseTo(1_000)
    expect(timeline.spanOf([word(0.95, 1.5)])!.startMs).toBeCloseTo(30_000)
  })

  it('takes late and bunched frames as one burst', () => {
    const timeline = new SpokenTimeline()
    for (const arrivedAtMs of [0, 20, 95, 95, 96, 100]) timeline.sent(FRAME_SEC, arrivedAtMs)

    expect(timeline.spanOf([word(0.06, 0.12)])!.endMs).toBeCloseTo(120)
  })

  it('puts a line with no words at the end of the audio, and one with no audio nowhere', () => {
    const timeline = new SpokenTimeline()
    expect(timeline.spanOf([word(0, 1)])).toBeNull()
    speak(timeline, 5_000, 2)
    expect(timeline.spanOf([])!.endMs).toBeCloseTo(7_000)
  })
})
