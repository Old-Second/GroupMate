import assert from 'node:assert/strict'
import test from 'node:test'
import {
  STORYBOARD_THUMB_DIM,
  chooseTargetFrameCount,
  computeCandidateFrameIndices,
  computeStoryboardCellSize,
  formatAnimatedStoryboardHint,
  gridForFrameCount,
  planAnimatedStoryboard,
  selectHighInfoKeyframes,
  type StoryboardProbeCandidate
} from '../../src/runtime/animated-storyboard.js'
import { createAnimatedRequestImageTransformer } from '../../src/runtime/animated-request-images.js'
import { createBrowserRenderPorts, type PictureBrowserManager } from '../../src/runtime/presentation/browser-render-ports.js'
import type { ModelRequest } from '../../src/agent/model/model-adapter.js'

function makeBlankThumb (val = 0): Uint8Array {
  return new Uint8Array(STORYBOARD_THUMB_DIM * STORYBOARD_THUMB_DIM).fill(val)
}

function makeRichThumb (seed: number, shiftX = 0): Uint8Array {
  const out = new Uint8Array(STORYBOARD_THUMB_DIM * STORYBOARD_THUMB_DIM)
  for (let y = 0; y < STORYBOARD_THUMB_DIM; y += 1) {
    for (let x = 0; x < STORYBOARD_THUMB_DIM; x += 1) {
      const px = (x + shiftX) % STORYBOARD_THUMB_DIM
      out[y * STORYBOARD_THUMB_DIM + x] = ((px * 31 + y * 57 + seed * 89) ^ (px * y * 5)) & 0xff
    }
  }
  return out
}

function makeTwoFrameGif (): Uint8Array {
  return Uint8Array.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00,
    0x3b
  ])
}

function makePngBytes (): Uint8Array {
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
  ])
}

test('computeCandidateFrameIndices handles small, exact, and large frame counts inclusively', () => {
  assert.deepEqual(computeCandidateFrameIndices(1), [0])
  assert.deepEqual(computeCandidateFrameIndices(5), [0, 1, 2, 3, 4])
  const large = computeCandidateFrameIndices(226, 32)
  assert.equal(large.length, 32)
  assert.equal(large[0], 0)
  assert.equal(large.at(-1), 225)
  for (let i = 1; i < large.length; i += 1) {
    assert.ok(large[i]! > large[i - 1]!)
  }
})

test('chooseTargetFrameCount and gridForFrameCount scale dynamically with frame count and duration', () => {
  assert.equal(chooseTargetFrameCount(2, 500), 2)
  assert.deepEqual(gridForFrameCount(2), { cols: 2, rows: 1 })
  assert.equal(chooseTargetFrameCount(3, 600), 3)
  assert.deepEqual(gridForFrameCount(3), { cols: 3, rows: 1 })
  assert.equal(chooseTargetFrameCount(10, 1_500), 4)
  assert.deepEqual(gridForFrameCount(4), { cols: 2, rows: 2 })
  assert.equal(chooseTargetFrameCount(29, 2_900), 6)
  assert.deepEqual(gridForFrameCount(6), { cols: 3, rows: 2 })
  assert.equal(chooseTargetFrameCount(51, 4_260), 9)
  assert.equal(chooseTargetFrameCount(226, 20_000), 9)
  assert.deepEqual(gridForFrameCount(9), { cols: 3, rows: 3 })
})

test('selectHighInfoKeyframes skips blank fades, prefers high-dwell scene changes, and snaps repetitive loops cleanly', () => {
  // 1) Fade-in blank frame 0 and fade-out blank frame 9 are skipped; distinct scenes + punchline dwell win
  const richStory: StoryboardProbeCandidate[] = [
    { frameIndex: 0, durationMs: 100, thumb: makeBlankThumb(0) },
    { frameIndex: 1, durationMs: 100, thumb: makeRichThumb(1) },
    { frameIndex: 2, durationMs: 100, thumb: makeRichThumb(1) },
    { frameIndex: 3, durationMs: 120, thumb: makeRichThumb(2) },
    { frameIndex: 4, durationMs: 120, thumb: makeRichThumb(3) },
    { frameIndex: 5, durationMs: 900, thumb: makeRichThumb(4) },
    { frameIndex: 6, durationMs: 120, thumb: makeRichThumb(5) },
    { frameIndex: 7, durationMs: 120, thumb: makeRichThumb(6) },
    { frameIndex: 8, durationMs: 100, thumb: makeRichThumb(7) },
    { frameIndex: 9, durationMs: 100, thumb: makeBlankThumb(255) }
  ]
  const chosen = selectHighInfoKeyframes(richStory, 4)
  assert.equal(chosen.length, 4)
  assert.equal(chosen.includes(0), false, 'blank fade-in should be skipped')
  assert.equal(chosen.includes(9), false, 'blank fade-out should be skipped')
  for (let i = 1; i < chosen.length; i += 1) {
    assert.ok(chosen[i]! > chosen[i - 1]!, 'chosen frames must stay strictly chronological')
  }

  // 2) Repetitive near-identical loop early-stops cleanly to 2 frames (2x1 grid) instead of duplicating wiggle frames
  const wiggleLoop: StoryboardProbeCandidate[] = Array.from({ length: 20 }, (_, i) => ({
    frameIndex: i,
    durationMs: 100,
    thumb: makeRichThumb(10, i % 2 === 0 ? 0 : 0)
  }))
  const loopChosen = selectHighInfoKeyframes(wiggleLoop, 9)
  assert.equal(loopChosen.length, 2)

  const plan = planAnimatedStoryboard({
    totalFrames: 29,
    width: 300,
    height: 300,
    estimatedDurationMs: 2_900,
    candidates: richStory.map((c, idx) => ({ ...c, frameIndex: idx * 3 }))
  })
  assert.equal(plan.cols, 3)
  assert.equal(plan.rows, 2)
  assert.equal(plan.meta.frameCount, 6)
  assert.match(formatAnimatedStoryboardHint(plan.meta), /3×2 网格共 6 帧/)
})

test('computeStoryboardCellSize preserves aspect ratios within maxDimension', () => {
  const wide = computeStoryboardCellSize(1600, 900, 3, 2, 1_280)
  assert.ok(wide.cellWidth > wide.cellHeight)
  assert.ok(wide.cellWidth * 3 + 16 <= 1_280)

  const tall = computeStoryboardCellSize(500, 1000, 2, 2, 1_280)
  assert.ok(tall.cellHeight > tall.cellWidth)
  assert.ok(tall.cellHeight * 2 + 12 <= 1_280)
})

test('createAnimatedRequestImageTransformer converts animated GIF URLs once via cache, leaves static PNG untouched, and fails open', async () => {
  const gif = makeTwoFrameGif()
  const png = makePngBytes()
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
  let fetchCalls = 0
  let renderCalls = 0

  const transformer = createAnimatedRequestImageTransformer({
    policyFetch: {
      async request (req) {
        fetchCalls += 1
        if (req.url.includes('fail')) throw new Error('network error')
        const isGif = req.url.includes('anim')
        return {
          url: new URL(req.url),
          finalUrl: req.url,
          status: 200,
          statusText: 'OK',
          contentType: isGif ? 'image/gif' : 'image/png',
          body: isGif ? gif : png
        }
      }
    },
    renderAnimatedStoryboard: async () => {
      renderCalls += 1
      return {
        bytes: fakeJpeg,
        mimeType: 'image/jpeg',
        meta: { frameCount: 4, totalSourceFrames: 12, durationMs: 1_800, cols: 2, rows: 2 }
      }
    }
  })

  const makeReq = (urls: string[]): ModelRequest => Object.freeze({
    model: 'vision-model',
    messages: Object.freeze([
      Object.freeze({ role: 'user' as const, content: '看看图', imageUrls: Object.freeze(urls) })
    ]),
    tools: Object.freeze([]),
    toolMode: 'disabled',
    streaming: false,
    maxOutputTokens: 256,
    reasoning: Object.freeze({ enabled: false })
  })

  // Static PNG stays in imageUrls
  const staticOut = await transformer(makeReq(['https://img.example/static.png']), new AbortController().signal)
  assert.deepEqual(staticOut.messages[0]?.role === 'user' ? staticOut.messages[0].imageUrls : [], ['https://img.example/static.png'])
  assert.equal(renderCalls, 0)

  // Animated GIF converts to storyboard inline data URL + hint
  const animOut = await transformer(makeReq(['https://img.example/anim.gif']), new AbortController().signal)
  const msg = animOut.messages[0]!
  assert.equal(msg.role, 'user')
  if (msg.role === 'user') {
    assert.equal(msg.imageUrls, undefined)
    assert.equal(msg.imageDataUrls?.length, 1)
    assert.match(msg.imageDataUrls?.[0] ?? '', /^data:image\/jpeg;base64,/)
    assert.match(msg.content, /2×2 网格共 4 帧/)
  }
  assert.equal(fetchCalls, 2)
  assert.equal(renderCalls, 1)

  // Second turn hits cache without re-fetching or re-rendering
  const cachedOut = await transformer(makeReq(['https://img.example/anim.gif']), new AbortController().signal)
  assert.equal(cachedOut.messages[0]?.role === 'user' ? cachedOut.messages[0].imageDataUrls?.length : 0, 1)
  assert.equal(fetchCalls, 2)
  assert.equal(renderCalls, 1)

  // Fetch failure fails open without throwing
  const failOut = await transformer(makeReq(['https://img.example/fail.gif']), new AbortController().signal)
  assert.deepEqual(failOut.messages[0]?.role === 'user' ? failOut.messages[0].imageUrls : [], ['https://img.example/fail.gif'])
})

test('createBrowserRenderPorts.renderAnimatedStoryboard uses an intercepted HTTPS origin and blocks non-data requests', async () => {
  const navigated: string[] = []
  const responded: string[] = []
  const aborted: string[] = []
  let reqHandler: ((req: {
    url(): string
    respond?(r: { status: number; contentType: string; body: string }): Promise<void>
    continue(): Promise<void>
    abort(code?: string): Promise<void>
  }) => void) | undefined
  let evaluateStep = 0

  const page = {
    isClosed: () => false,
    close: async () => undefined,
    setViewport: async () => undefined,
    setContent: async () => undefined,
    setRequestInterception: async () => undefined,
    on: (ev: string, fn: typeof reqHandler) => { if (ev === 'request') reqHandler = fn },
    off: (ev: string, fn: typeof reqHandler) => { if (ev === 'request' && reqHandler === fn) reqHandler = undefined },
    goto: async (url: string) => {
      navigated.push(url)
      reqHandler?.({
        url: () => url,
        respond: async () => { responded.push(url) },
        continue: async () => undefined,
        abort: async () => undefined
      })
      reqHandler?.({
        url: () => 'https://external.example/leak.js',
        continue: async () => undefined,
        abort: async () => { aborted.push('https://external.example/leak.js') }
      })
    },
    evaluate: async () => {
      evaluateStep += 1
      if (evaluateStep === 1) {
        return {
          kind: 'probe',
          totalFrames: 2,
          width: 200,
          height: 200,
          estimatedDurationMs: 400,
          candidates: [
            { frameIndex: 0, durationMs: 200, thumbBase64: Buffer.from(makeRichThumb(1)).toString('base64') },
            { frameIndex: 1, durationMs: 200, thumbBase64: Buffer.from(makeRichThumb(2)).toString('base64') }
          ]
        }
      }
      return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString('base64')
    },
    screenshot: async () => new Uint8Array()
  }
  const browser = {
    isConnected: () => true,
    close: async () => undefined,
    newPage: async () => page
  }
  const ports = createBrowserRenderPorts({
    manager: async () => ({ browser, getBrowser: async () => browser }) as unknown as PictureBrowserManager,
    timeout: () => 5_000,
    closeRemoteBrowser: () => false,
    onRelease: () => undefined
  })

  const res = await ports.renderAnimatedStoryboard(makeTwoFrameGif(), 'image/gif')
  assert.ok(res)
  assert.equal(res.mimeType, 'image/jpeg')
  assert.deepEqual(res.meta, { frameCount: 2, totalSourceFrames: 2, durationMs: 400, cols: 2, rows: 1 })
  assert.deepEqual(navigated, ['https://storyboard.invalid/'])
  assert.deepEqual(responded, ['https://storyboard.invalid/'])
  assert.deepEqual(aborted, ['https://external.example/leak.js'])
  assert.equal(reqHandler, undefined, 'request listener must be detached after render')
})
