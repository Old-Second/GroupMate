import fs from 'node:fs'
import { Config } from './utils/config.js'
import { newFetch } from './utils/proxy.js'
import { collectProcessors } from './utils/postprocessors/BasicProcessor.js'
import { convertFaces } from './utils/face.js'
import {
  convertSpeaker,
  generateVitsAudio,
  speakers as vitsSpeakers
} from './utils/tts.js'
import AzureTTS, {
  supportConfigurations as azureVoices
} from './utils/tts/microsoft-azure.js'
import VoiceVoxTTS, {
  supportConfigurations as voiceVoxVoices
} from './utils/tts/voicevox.js'
import { bootstrapGroupMateHost } from './dist/runtime/host/host-composition.js'

const ensureSegment = async () => {
  if (globalThis.segment) return globalThis.segment
  try {
    globalThis.segment = (await import('icqq')).segment
  } catch {
    globalThis.segment = (await import('oicq')).segment
  }
  return globalThis.segment
}

const { apps } = await bootstrapGroupMateHost({
  config: Config,
  setTtsMode: mode => { Config.ttsMode = mode },
  redis: globalThis.redis,
  runtimeStatusPath: new URL('./data/runtime-status.json', import.meta.url).pathname,
  logger: globalThis.logger,
  hostBot: () => globalThis.Bot,
  loadHostConfig: async () => (await import('../../lib/config/config.js')).default,
  ensureSegment,
  segment: () => globalThis.segment,
  setGlobalNamespace: value => { globalThis.chatgpt = value },
  fetch: newFetch,
  readTextFileSync: filePath => fs.readFileSync(filePath, 'utf8'),
  readTextFile: async filePath => await fs.promises.readFile(filePath, 'utf8'),
  statFile: async localPath => await fs.promises.stat(localPath),
  readFile: async localPath => await fs.promises.readFile(localPath),
  unlinkFile: async localPath => await fs.promises.unlink(localPath),
  listAppFiles: directory => fs.readdirSync(directory),
  importAppModule: async file => await import(`./apps/${file}`),
  loadPostprocessors: async () => await collectProcessors('post'),
  convertFaces,
  loadBrowserManager: async () => (await import('./utils/browser.js')).default,
  loadUploadRecord: async () => (await import('./utils/uploadRecord.js')).default,
  vitsSpeakers,
  convertSpeaker,
  generateVitsAudio,
  azureVoices,
  azureTts: AzureTTS,
  voiceVoxVoices,
  voiceVoxTts: VoiceVoxTTS
})

export { apps }
