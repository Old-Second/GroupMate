export const STORYBOARD_THUMB_DIM = 48
export const MAX_STORYBOARD_CANDIDATES = 32
export const STORYBOARD_GAP_PX = 4

export interface AnimatedStoryboardMeta {
  readonly frameCount: number
  readonly totalSourceFrames: number
  readonly durationMs: number
  readonly cols: number
  readonly rows: number
}

export interface AnimatedStoryboardResult {
  readonly bytes: Uint8Array
  readonly mimeType: 'image/jpeg'
  readonly meta: AnimatedStoryboardMeta
}

export interface AnimatedStoryboardOptions {
  readonly maxDimension?: number
  readonly maxBytes?: number
}

export type AnimatedStoryboardRenderFn = (
  bytes: Uint8Array,
  mimeType: string,
  options?: AnimatedStoryboardOptions,
  signal?: AbortSignal
) => Promise<AnimatedStoryboardResult | null>

export interface StoryboardProbeCandidate {
  readonly frameIndex: number
  readonly durationMs: number
  readonly thumb: Uint8Array
}

export interface StoryboardProbe {
  readonly totalFrames: number
  readonly width: number
  readonly height: number
  readonly estimatedDurationMs: number
  readonly candidates: readonly StoryboardProbeCandidate[]
}

export interface StoryboardPlan {
  readonly cols: number
  readonly rows: number
  readonly cellWidth: number
  readonly cellHeight: number
  readonly chosenFrameIndices: readonly number[]
  readonly meta: AnimatedStoryboardMeta
}

const BLANK_INFO_THRESHOLD = 4.0
const ANCHOR_DIFF_THRESHOLD = 5.0
const LOOP_DIFF_THRESHOLD = 6.5

export function computeCandidateFrameIndices (
  totalFrames: number,
  maxCandidates = MAX_STORYBOARD_CANDIDATES
): readonly number[] {
  const total = Math.max(1, Math.trunc(totalFrames))
  const cap = Math.max(1, Math.trunc(maxCandidates))
  if (total <= 1) return Object.freeze([0])
  if (total <= cap) {
    const all: number[] = []
    for (let i = 0; i < total; i += 1) all.push(i)
    return Object.freeze(all)
  }
  const indices: number[] = []
  const seen = new Set<number>()
  for (let i = 0; i < cap; i += 1) {
    const idx = Math.min(total - 1, Math.round((i * (total - 1)) / (cap - 1)))
    if (!seen.has(idx)) {
      seen.add(idx)
      indices.push(idx)
    }
  }
  if (indices.at(-1) !== total - 1) indices.push(total - 1)
  return Object.freeze(indices)
}

export function chooseTargetFrameCount (totalFrames: number, durationMs: number): number {
  const total = Math.max(1, Math.trunc(totalFrames))
  const duration = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0)
  if (total <= 1) return 1
  if (total === 2) return 2
  if (total === 3) return 3
  if (total <= 16 && duration <= 2_500) return 4
  if (total <= 45 && duration <= 6_000) return 6
  return 9
}

export function gridForFrameCount (count: number): { readonly cols: number; readonly rows: number } {
  const n = Math.max(1, Math.trunc(count))
  if (n <= 1) return Object.freeze({ cols: 1, rows: 1 })
  if (n === 2) return Object.freeze({ cols: 2, rows: 1 })
  if (n === 3) return Object.freeze({ cols: 3, rows: 1 })
  if (n === 4) return Object.freeze({ cols: 2, rows: 2 })
  if (n <= 6) return Object.freeze({ cols: 3, rows: 2 })
  return Object.freeze({ cols: 3, rows: 3 })
}

function measureThumbInfo (thumb: Uint8Array, dim = STORYBOARD_THUMB_DIM): number {
  const pixels = dim * dim
  if (thumb.byteLength < pixels) return 0
  let sum = 0
  for (let i = 0; i < pixels; i += 1) sum += thumb[i]!
  const mean = sum / pixels

  let varianceSum = 0
  for (let i = 0; i < pixels; i += 1) {
    const diff = thumb[i]! - mean
    varianceSum += diff * diff
  }
  const contrast = Math.sqrt(varianceSum / pixels)

  let edgeSum = 0
  let edgeCount = 0
  for (let y = 0; y < dim - 1; y += 1) {
    const row = y * dim
    for (let x = 0; x < dim - 1; x += 1) {
      const cur = thumb[row + x]!
      edgeSum += Math.abs(cur - thumb[row + x + 1]!) + Math.abs(cur - thumb[row + dim + x]!)
      edgeCount += 2
    }
  }
  const edgeEnergy = edgeCount > 0 ? edgeSum / edgeCount : 0
  return edgeEnergy * 0.7 + contrast * 0.3
}

function frameDiff (a: Uint8Array, b: Uint8Array, dim = STORYBOARD_THUMB_DIM): number {
  const pixels = Math.min(dim * dim, a.byteLength, b.byteLength)
  if (pixels <= 0) return 0
  let sum = 0
  for (let i = 0; i < pixels; i += 1) {
    sum += Math.abs(a[i]! - b[i]!)
  }
  return sum / pixels
}

function snapCleanGridCount (count: number): number {
  if (count >= 9) return 9
  if (count >= 6) return 6
  if (count >= 4) return 4
  if (count >= 3) return 3
  if (count >= 2) return 2
  return 1
}

export function selectHighInfoKeyframes (
  candidates: readonly StoryboardProbeCandidate[],
  targetCount: number
): readonly number[] {
  if (candidates.length === 0) return Object.freeze([])
  const cap = Math.max(1, Math.min(Math.trunc(targetCount), candidates.length))
  if (candidates.length <= cap) {
    return Object.freeze(candidates.map(c => c.frameIndex).sort((a, b) => a - b))
  }

  const count = candidates.length
  const infos = candidates.map(c => measureThumbInfo(c.thumb))
  const maxInfo = Math.max(...infos, 1)
  const isBlank = infos.map(info => info < BLANK_INFO_THRESHOLD)
  const dwellBoosts = candidates.map(c =>
    1 + Math.min(0.6, Math.log1p(Math.max(0, c.durationMs) / 150) * 0.35)
  )

  const pickBestInRange = (start: number, endExclusive: number, allowBlank: boolean): number => {
    let bestIdx = -1
    let bestScore = -1
    for (let i = start; i < endExclusive; i += 1) {
      if (!allowBlank && isBlank[i]) continue
      const score = infos[i]! * dwellBoosts[i]!
      if (score > bestScore) {
        bestScore = score
        bestIdx = i
      }
    }
    return bestIdx
  }

  const headEnd = Math.max(1, Math.ceil(count * 0.2))
  let anchor1 = pickBestInRange(0, headEnd, false)
  if (anchor1 < 0) anchor1 = pickBestInRange(0, count, false)
  if (anchor1 < 0) anchor1 = 0

  const tailStart = Math.min(count - 1, Math.max(0, count - Math.ceil(count * 0.2)))
  let anchor2 = pickBestInRange(tailStart, count, false)
  if (anchor2 < 0 || anchor2 === anchor1 || frameDiff(candidates[anchor1]!.thumb, candidates[anchor2]!.thumb) < ANCHOR_DIFF_THRESHOLD) {
    let farthest = -1
    let farthestScore = -1
    for (let i = 0; i < count; i += 1) {
      if (i === anchor1 || isBlank[i]) continue
      const diff = frameDiff(candidates[anchor1]!.thumb, candidates[i]!.thumb)
      const score = diff * (0.6 + 0.4 * (infos[i]! / maxInfo)) * dwellBoosts[i]!
      if (score > farthestScore) {
        farthestScore = score
        farthest = i
      }
    }
    if (farthest >= 0) {
      anchor2 = farthest
    } else if (anchor2 < 0 || anchor2 === anchor1) {
      anchor2 = anchor1 === count - 1 ? 0 : count - 1
    }
  }

  const selected: number[] = [anchor1]
  const selectedSet = new Set<number>([anchor1])
  if (cap >= 2 && anchor2 !== anchor1) {
    selected.push(anchor2)
    selectedSet.add(anchor2)
  }

  while (selected.length < cap) {
    let bestIdx = -1
    let bestScore = -1
    let bestMinDiff = -1
    for (let i = 0; i < count; i += 1) {
      if (selectedSet.has(i) || isBlank[i]) continue
      let minDiff = Number.POSITIVE_INFINITY
      for (const s of selected) {
        const d = frameDiff(candidates[i]!.thumb, candidates[s]!.thumb)
        if (d < minDiff) minDiff = d
      }
      const normInfo = infos[i]! / maxInfo
      const score = minDiff * (0.4 + 0.6 * normInfo) * dwellBoosts[i]!
      if (score > bestScore) {
        bestScore = score
        bestIdx = i
        bestMinDiff = minDiff
      }
    }
    if (bestIdx < 0) break
    if (selected.length >= 2 && bestMinDiff < LOOP_DIFF_THRESHOLD) break
    selected.push(bestIdx)
    selectedSet.add(bestIdx)
  }

  const snappedCount = Math.min(selected.length, snapCleanGridCount(selected.length))
  const finalIndices = selected
    .slice(0, Math.max(1, snappedCount))
    .map(idx => candidates[idx]!.frameIndex)
    .sort((a, b) => a - b)

  return Object.freeze(finalIndices)
}

export function computeStoryboardCellSize (
  srcWidth: number,
  srcHeight: number,
  cols: number,
  rows: number,
  maxDimension = 1_280
): { readonly cellWidth: number; readonly cellHeight: number } {
  const safeCols = Math.max(1, Math.trunc(cols))
  const safeRows = Math.max(1, Math.trunc(rows))
  const frameCount = safeCols * safeRows
  const rawRatio = srcWidth > 0 && srcHeight > 0 ? srcWidth / srcHeight : 1
  const ratio = Math.min(2.5, Math.max(0.4, rawRatio))

  const perCellMax = frameCount <= 4 ? 420 : (frameCount <= 6 ? 360 : 340)
  let cellWidth = ratio >= 1 ? perCellMax : Math.max(64, Math.round(perCellMax * ratio))
  let cellHeight = ratio >= 1 ? Math.max(64, Math.round(perCellMax / ratio)) : perCellMax

  const maxTotal = Math.max(256, Math.min(1_920, Math.trunc(maxDimension)))
  const totalW = safeCols * cellWidth + (safeCols + 1) * STORYBOARD_GAP_PX
  const totalH = safeRows * cellHeight + (safeRows + 1) * STORYBOARD_GAP_PX
  const scale = Math.min(1, maxTotal / totalW, maxTotal / totalH)
  if (scale < 1) {
    cellWidth = Math.max(48, Math.floor(cellWidth * scale))
    cellHeight = Math.max(48, Math.floor(cellHeight * scale))
  }
  return Object.freeze({ cellWidth, cellHeight })
}

export function planAnimatedStoryboard (
  probe: StoryboardProbe,
  maxDimension = 1_280
): StoryboardPlan {
  const targetCount = chooseTargetFrameCount(probe.totalFrames, probe.estimatedDurationMs)
  const chosenFrameIndices = selectHighInfoKeyframes(probe.candidates, targetCount)
  const { cols, rows } = gridForFrameCount(chosenFrameIndices.length)
  const { cellWidth, cellHeight } = computeStoryboardCellSize(
    probe.width,
    probe.height,
    cols,
    rows,
    maxDimension
  )
  const meta: AnimatedStoryboardMeta = Object.freeze({
    frameCount: chosenFrameIndices.length,
    totalSourceFrames: Math.max(chosenFrameIndices.length, Math.trunc(probe.totalFrames)),
    durationMs: Math.max(0, Math.round(probe.estimatedDurationMs)),
    cols,
    rows
  })
  return Object.freeze({
    cols,
    rows,
    cellWidth,
    cellHeight,
    chosenFrameIndices,
    meta
  })
}

export function formatAnimatedStoryboardHint (
  meta: AnimatedStoryboardMeta,
  indexLabel?: string
): string {
  const subject = indexLabel !== undefined && indexLabel.trim() !== ''
    ? `${indexLabel.trim()}为`
    : '该图片为'
  const seconds = (Math.max(0, meta.durationMs) / 1_000).toFixed(1)
  return `${subject}动图按时间顺序提取的高信息量关键帧拼图（${meta.cols}×${meta.rows} 网格共 ${meta.frameCount} 帧，原动图 ${meta.totalSourceFrames} 帧 / 约 ${seconds} 秒）。请按左上角 1→${meta.frameCount} 编号顺序综合理解完整动作、情绪反转与最终字幕，不要把网格拼图本身描述成“四格/九格漫画”。`
}
