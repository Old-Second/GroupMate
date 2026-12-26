import { findAzureVoice } from './host-chat-policy.js'
import { resolveTtsMode } from './host-config-projection.js'
import type { HostConfigSource } from './host-config-values.js'
import type { HostAzureVoice } from './host-voice-tables.js'
import type { SafeTextAtom } from '../presentation/yunzai-outbound-port.js'
import {
  createRuntimePresentationHooks,
  type RuntimePresentationHooks
} from '../runtime-presentation-hooks.js'

export interface HostPresentationHookFactory {
  forActiveEvent(event: unknown): RuntimePresentationHooks
}
import type { ChatPreferencePort } from '../yunzai-chat-controller.js'

export interface HostPresentationHooksRedis {
  set(key: string, value: string): Promise<unknown>
}

export interface HostPresentationHooksDependencies {
  readonly config: HostConfigSource
  readonly redis: HostPresentationHooksRedis
  readonly eventActorId: (event: unknown) => string
  readonly chatPreferences: ChatPreferencePort
  readonly azureVoices: readonly HostAzureVoice[]
  readonly loadPostprocessors: () => Promise<readonly unknown[]>
  readonly convertFaces: (text: string, enableRobotAt: boolean, event: unknown) => Promise<unknown>
}

function record (value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object'
    ? value as Readonly<Record<string, unknown>>
    : {}
}

export function safeTextAtoms (value: unknown, fallback: string): readonly SafeTextAtom[] {
  const source = Array.isArray(value) ? value : [value]
  const atoms: SafeTextAtom[] = []
  for (const item of source) {
    if (typeof item === 'string' && item !== '') {
      atoms.push(Object.freeze({ kind: 'text', text: item }))
      continue
    }
    if (item === null || typeof item !== 'object') continue
    const segment = item as Readonly<Record<string, unknown>>
    const data = record(segment.data)
    if (segment.type === 'at') {
      const target = segment.qq ?? data.qq ?? segment.text ?? data.text
      if (target === 'all') atoms.push(Object.freeze({ kind: 'at', target: 'all' }))
      else if (target !== undefined && target !== null) {
        atoms.push(Object.freeze({
          kind: 'at',
          target: Object.freeze({ userId: String(target) })
        }))
      }
    } else if (segment.type === 'face') {
      const faceId = Number(segment.id ?? data.id)
      if (Number.isSafeInteger(faceId) && faceId >= 0) {
        atoms.push(Object.freeze({ kind: 'face', faceId }))
      }
    } else if (segment.type === 'markdown') {
      const markdown = segment.markdown ?? segment.content ?? data.content
      if (typeof markdown === 'string') {
        atoms.push(Object.freeze({ kind: 'markdown', markdown }))
      }
    }
  }
  return Object.freeze(atoms.length > 0
    ? atoms
    : [Object.freeze({ kind: 'text', text: fallback })])
}

interface HostEventHandler {
  readonly has?: (name: string) => boolean
  readonly call?: (name: string, event: unknown, payload: Readonly<Record<string, unknown>>) => unknown
}

function eventHandler (event: unknown): HostEventHandler | undefined {
  const runtime = record(record(event).runtime)
  const handler = runtime.handler
  if (handler === null || typeof handler !== 'object') return undefined
  return handler as HostEventHandler
}

export function createHostPresentationHooks (
  dependencies: HostPresentationHooksDependencies
): HostPresentationHookFactory {
  async function updateEmotionFeedback (event: unknown, text: string): Promise<void> {
    const actorId = dependencies.eventActorId(event)
    const config = dependencies.config
    if (actorId === '' || resolveTtsMode(config) !== 'azure' ||
      config.enhanceAzureTTSEmotion !== true || config.azureTTSEmotion !== true) return
    const preferences = await dependencies.chatPreferences.load(actorId)
    if (!preferences.useTTS) return
    const supported = findAzureVoice(dependencies.azureVoices, preferences.ttsRoleAzure)?.emotion
    if (supported === undefined || supported === null || typeof supported !== 'object') return
    const markers = [...String(text).matchAll(
      /\[\s*['`’‘]?([\p{L}\p{N}_]+)[`’‘']?\s*[,，、]\s*([\d.]+)\s*\]/gu
    )]
    let flag = '1'
    if (markers.length > 1) flag = '3'
    else if (markers.length === 1) {
      const firstMarker = markers[0]?.[1]
      flag = typeof firstMarker === 'string' && Object.hasOwn(supported, firstMarker) ? '0' : '2'
    }
    await dependencies.redis.set(`CHATGPT:WRONG_EMOTION:${actorId}`, flag)
  }

  return Object.freeze<HostPresentationHookFactory>({
    forActiveEvent (event: unknown) {
      return createRuntimePresentationHooks({
        loadPostprocessors: async () => await dependencies.loadPostprocessors() as never,
        async convertText ({ text, enableRobotAt, enableMarkdown }) {
          const handler = eventHandler(event)
          if (enableMarkdown && handler?.has?.('chatgpt.markdown.convert') &&
            typeof handler.call === 'function') {
            try {
              const mdResult = await handler.call('chatgpt.markdown.convert', event, {
                content: text,
                use: 'api',
                prompt: ''
              })
              if (mdResult !== undefined && mdResult !== null) {
                return safeTextAtoms(mdResult, text)
              }
            } catch {
              // Fall back to the face/at conversion result.
            }
          }
          const converted = await dependencies.convertFaces(text, enableRobotAt, event)
          return safeTextAtoms(converted, text)
        },
        notifyResponsePost (input) {
          void updateEmotionFeedback(event, input.text).catch(() => undefined)
          const handler = eventHandler(event)
          if (!handler?.has?.('chatgpt.response.post') || typeof handler.call !== 'function') return
          try {
            void Promise.resolve(handler.call('chatgpt.response.post', event, {
              content: input.text,
              thinking: input.hasReasoning ? 'available' : '',
              use: 'api',
              prompt: ''
            })).catch(() => undefined)
          } catch {
            // Post-response hooks are fire-and-forget.
          }
        }
      })
    }
  })
}
