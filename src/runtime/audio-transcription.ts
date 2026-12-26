import { execFile as nodeExecFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { NetworkRequestPolicy } from '../agent/tools/network-policy.js'
import {
  MAX_DEEPSEEK_AUDIO_BYTES,
  type DeepSeekToolClient
} from './tools/deepseek-tool-client.js'
import type { PolicyFetch } from './tools/policy-fetch.js'

const execFileAsync = promisify(nodeExecFile)
const MAX_TRANSCRIPT_CODE_POINTS = 2_000
const MAX_RECORD_SEGMENTS = 4
const FFMPEG_TIMEOUT_MS = 15_000

const OPEN_AUDIO_POLICY: NetworkRequestPolicy = Object.freeze({
  kind: 'open_http',
  maxBytes: MAX_DEEPSEEK_AUDIO_BYTES,
  allowedContentTypes: Object.freeze(['audio/*', 'application/octet-stream'])
})

export interface InboundRecordSegment {
  readonly file?: string
  readonly url?: string
}

export interface AudioTranscriptionDependencies {
  readonly deepseekClient: Pick<DeepSeekToolClient, 'isConfigured' | 'transcribeAudio'>
  readonly policyFetch: Pick<PolicyFetch, 'request'>
  readonly readLocalFile?: (localPath: string) => Promise<Uint8Array>
  readonly transcodeToWav?: (inputBytes: Uint8Array, signal?: AbortSignal) => Promise<Uint8Array | null>
}

function isRecord (value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringField (obj: Record<string, unknown>, key: string): string {
  const direct = obj[key]
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  const nested = isRecord(obj.data) ? obj.data[key] : undefined
  return typeof nested === 'string' && nested.trim() !== '' ? nested.trim() : ''
}

export function collectRecordSegments (segments: unknown): readonly InboundRecordSegment[] {
  if (!Array.isArray(segments)) return Object.freeze([])
  const results: InboundRecordSegment[] = []
  for (const item of segments) {
    if (results.length >= MAX_RECORD_SEGMENTS || !isRecord(item) || item.type !== 'record') continue
    const file = stringField(item, 'file')
    const url = stringField(item, 'url')
    if (file !== '' || url !== '') {
      results.push(Object.freeze({
        ...(file === '' ? {} : { file }),
        ...(url === '' ? {} : { url })
      }))
    }
  }
  return Object.freeze(results)
}

export function detectDeepSeekAudioFormat (bytes: Uint8Array): {
  readonly format: 'wav' | 'ogg'
  readonly mimeType: string
  readonly filename: string
} | null {
  if (bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) {
    return { format: 'wav', mimeType: 'audio/wav', filename: 'voice.wav' }
  }
  if (bytes.byteLength >= 4 &&
    bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return { format: 'ogg', mimeType: 'audio/ogg', filename: 'voice.ogg' }
  }
  return null
}

async function defaultReadLocalFile (localPath: string): Promise<Uint8Array> {
  const cleaned = localPath.replace(/^file:\/\//, '')
  if (cleaned === '' || cleaned.includes('\0')) {
    throw new Error('audio file path invalid')
  }
  const resolved = await fs.realpath(cleaned)
  const tmpReal = await fs.realpath(os.tmpdir()).catch(() => os.tmpdir())
  const cwdReal = await fs.realpath(process.cwd()).catch(() => process.cwd())
  const allowedRoots = [
    tmpReal,
    path.join(cwdReal, 'data'),
    path.join(cwdReal, 'plugins', 'GroupMate', 'data')
  ]
  const inAllowed = allowedRoots.some(root => resolved === root || resolved.startsWith(root + path.sep)) ||
    /\/(?:nt_data|ntqq|llbot|Napcat|QQ)\//i.test(resolved)
  if (!inAllowed) {
    throw new Error('audio file path outside allowed directories')
  }
  const stat = await fs.stat(resolved)
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_DEEPSEEK_AUDIO_BYTES) {
    throw new Error('audio file size invalid')
  }
  return new Uint8Array(await fs.readFile(resolved))
}

async function defaultTranscodeToWav (inputBytes: Uint8Array, signal?: AbortSignal): Promise<Uint8Array | null> {
  const id = randomUUID()
  const dir = os.tmpdir()
  const inPath = path.join(dir, `gm-asr-in-${id}.bin`)
  const outPath = path.join(dir, `gm-asr-out-${id}.wav`)
  try {
    await fs.writeFile(inPath, inputBytes)
    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', inPath,
        '-vn', '-sn', '-dn', '-t', '300', '-fs', String(MAX_DEEPSEEK_AUDIO_BYTES),
        '-ac', '1', '-ar', '16000', '-f', 'wav', outPath
      ],
      { timeout: FFMPEG_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }
    )
    const stat = await fs.stat(outPath)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_DEEPSEEK_AUDIO_BYTES) return null
    return new Uint8Array(await fs.readFile(outPath))
  } catch {
    return null
  } finally {
    await fs.unlink(inPath).catch(() => undefined)
    await fs.unlink(outPath).catch(() => undefined)
  }
}

async function loadAudioBytes (
  source: string,
  deps: AudioTranscriptionDependencies,
  signal?: AbortSignal
): Promise<Uint8Array | null> {
  const readLocal = deps.readLocalFile ?? defaultReadLocalFile
  if (source.startsWith('base64://')) {
    const raw = source.slice('base64://'.length)
    // Reject oversized base64 payloads before allocating the decoded Buffer.
    if (raw.length === 0 || raw.length > Math.ceil(MAX_DEEPSEEK_AUDIO_BYTES * 4 / 3) + 64) {
      return null
    }
    const buf = Buffer.from(raw, 'base64')
    return buf.byteLength > 0 && buf.byteLength <= MAX_DEEPSEEK_AUDIO_BYTES ? new Uint8Array(buf) : null
  }
  if (/^https?:\/\//i.test(source)) {
    try {
      const response = await deps.policyFetch.request({
        url: source,
        policy: OPEN_AUDIO_POLICY,
        timeoutMs: 15_000,
        ...(signal === undefined ? {} : { signal })
      })
      if (response.status < 200 || response.status >= 300) return null
      return response.body.byteLength > 0 && response.body.byteLength <= MAX_DEEPSEEK_AUDIO_BYTES
        ? response.body
        : null
    } catch {
      return null
    }
  }
  try {
    const bytes = await readLocal(source)
    return bytes.byteLength > 0 && bytes.byteLength <= MAX_DEEPSEEK_AUDIO_BYTES ? bytes : null
  } catch {
    return null
  }
}

async function resolveRecordBytes (
  event: unknown,
  segment: InboundRecordSegment,
  deps: AudioTranscriptionDependencies,
  signal?: AbortSignal
): Promise<Uint8Array | null> {
  const bot = isRecord(event) && isRecord(event.bot) ? event.bot : undefined
  const sendApi = typeof bot?.sendApi === 'function'
    ? bot.sendApi as (api: string, params: Readonly<Record<string, unknown>>) => Promise<unknown>
    : undefined

  if (sendApi !== undefined && segment.file !== undefined && segment.file !== '') {
    try {
      const timeout = AbortSignal.timeout(10_000)
      const combined = signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout
      const response = await Promise.race([
        sendApi.call(bot, 'get_record', { file: segment.file, out_format: 'wav' }),
        new Promise<null>(resolve => {
          if (combined.aborted) { resolve(null); return }
          combined.addEventListener('abort', () => resolve(null), { once: true })
        })
      ])
      const data = isRecord(response) && isRecord(response.data) ? response.data : (isRecord(response) ? response : {})
      const candidates = [data.base64, data.file, data.url].filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      for (const candidate of candidates) {
        const normalized = candidate === data.base64 && !candidate.startsWith('base64://')
          ? `base64://${candidate}`
          : candidate
        const loaded = await loadAudioBytes(normalized, deps, signal)
        if (loaded !== null) return loaded
      }
    } catch {
      // Fall through to direct URL/file fallback.
    }
  }

  for (const fallback of [segment.url, segment.file]) {
    if (fallback === undefined || fallback === '') continue
    const loaded = await loadAudioBytes(fallback, deps, signal)
    if (loaded !== null) return loaded
  }
  return null
}

function clipTranscript (text: string): string {
  const normalized = text.normalize('NFC').replace(/\s+/g, ' ').trim()
  return [...normalized].slice(0, MAX_TRANSCRIPT_CODE_POINTS).join('')
}

export async function transcribeEventRecords (
  event: unknown,
  deps: AudioTranscriptionDependencies,
  signal?: AbortSignal
): Promise<readonly string[]> {
  if (!deps.deepseekClient.isConfigured()) return Object.freeze([])
  const segments = isRecord(event) ? collectRecordSegments(event.message) : []
  if (segments.length === 0) return Object.freeze([])

  const transcode = deps.transcodeToWav ?? defaultTranscodeToWav
  const transcripts: string[] = []
  for (const segment of segments) {
    if (signal?.aborted === true) break
    let bytes = await resolveRecordBytes(event, segment, deps, signal)
    if (bytes === null) continue
    let detected = detectDeepSeekAudioFormat(bytes)
    if (detected === null) {
      const wav = await transcode(bytes, signal)
      if (wav === null) continue
      bytes = wav
      detected = detectDeepSeekAudioFormat(bytes)
      if (detected === null) continue
    }
    const result = await deps.deepseekClient.transcribeAudio(
      { bytes, filename: detected.filename, mimeType: detected.mimeType },
      signal
    )
    if (result.ok && result.data.text !== '') {
      const clipped = clipTranscript(result.data.text)
      if (clipped !== '') transcripts.push(`[语音转写: ${clipped}]`)
    }
  }
  return Object.freeze(transcripts)
}
