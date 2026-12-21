import assert from 'node:assert/strict'
import test from 'node:test'
import {
  collectRecordSegments,
  detectDeepSeekAudioFormat,
  transcribeEventRecords
} from '../../src/runtime/audio-transcription.js'

const WAV_BYTES = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary')
const OGG_BYTES = Buffer.from('OggS\x00\x02\x00\x00', 'binary')
const SILK_BYTES = Buffer.from('\x02#!SILK_V3abc', 'binary')

test('detectDeepSeekAudioFormat recognizes WAV and Ogg headers only', () => {
  assert.equal(detectDeepSeekAudioFormat(WAV_BYTES)?.format, 'wav')
  assert.equal(detectDeepSeekAudioFormat(OGG_BYTES)?.format, 'ogg')
  assert.equal(detectDeepSeekAudioFormat(SILK_BYTES), null)
})

test('collectRecordSegments extracts flattened and nested OneBot record segments', () => {
  const segs = collectRecordSegments([
    { type: 'text', text: 'ignore' },
    { type: 'record', file: 'a.silk' },
    { type: 'record', data: { url: 'https://cdn.example.com/b.wav' } }
  ])
  assert.equal(segs.length, 2)
  assert.equal(segs[0]?.file, 'a.silk')
  assert.equal(segs[1]?.url, 'https://cdn.example.com/b.wav')
})

test('transcribeEventRecords uses NapCat get_record and falls back to ffmpeg transcoding', async () => {
  let transcoded = 0
  const calls: Array<{ filename: string; mimeType?: string }> = []
  const event = {
    message: [{ type: 'record', file: 'voice.silk' }],
    bot: {
      sendApi: async (api: string, params: Record<string, unknown>) => {
        assert.equal(api, 'get_record')
        assert.equal(params.out_format, 'wav')
        return { data: { base64: SILK_BYTES.toString('base64') } }
      }
    }
  }
  const texts = await transcribeEventRecords(event, {
    deepseekClient: {
      isConfigured: () => true,
      transcribeAudio: async input => {
        calls.push({ filename: input.filename, mimeType: input.mimeType })
        return { ok: true, data: { text: '今天天气不错', durationMs: 1200 } }
      }
    },
    policyFetch: {
      request: async () => { throw new Error('unexpected fetch') }
    },
    transcodeToWav: async () => {
      transcoded += 1
      return WAV_BYTES
    }
  })
  assert.equal(transcoded, 1)
  assert.deepEqual(calls, [{ filename: 'voice.wav', mimeType: 'audio/wav' }])
  assert.deepEqual(texts, ['[语音转写: 今天天气不错]'])
})
