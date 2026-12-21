import plugin from '../../../lib/plugins/plugin.js'
import { Config } from '../utils/config.js'
import { completeAuxiliaryText } from '../dist/runtime/auxiliary-completion-service.js'
import { createYunzaiPokeController } from '../dist/runtime/yunzai-poke-controller.js'

const pokeController = createYunzaiPokeController({
  policy: () => ({
    enabled: Config.enablePokeReply !== false,
    cooldownSeconds: Number(Config.pokeCooldownSeconds) || 30,
    pokeBackProbability: typeof Config.pokeBackProbability === 'number' ? Config.pokeBackProbability : 30,
    assistantLabel: typeof Config.assistantLabel === 'string' && Config.assistantLabel.trim() !== ''
      ? Config.assistantLabel.trim()
      : 'GroupMate'
  }),
  isMuted: async groupId => {
    if (await redis.get('CHATGPT:SHUT_UP:ALL')) return true
    return Boolean(await redis.get(`CHATGPT:SHUT_UP:${groupId}`))
  },
  generateReply: async ({ operatorName, assistantLabel }) => {
    const prompt = `群友「${operatorName}」刚在群里戳了戳你。请以「${assistantLabel}」的轻松口吻回一句极短的话（20 字以内，不要解释，不要加引号）。`
    const result = await completeAuxiliaryText({
      purpose: 'poke_reply',
      messages: [
        { role: 'system', content: '你是 QQ 群里的普通群友，回应戳一戳要简短俏皮自然。' },
        { role: 'user', content: prompt }
      ],
      maxOutputTokens: 64
    })
    return typeof result === 'string' ? result : null
  }
})

export class GroupMatePoke extends plugin {
  constructor () {
    super({
      name: 'GroupMate 戳一戳互动',
      dsc: '被群友戳一戳时短句回应或随机反戳（带群冷却防刷屏）',
      event: 'notice.group.poke',
      priority: 5000
    })
  }

  async accept (event) {
    return await pokeController.handlePoke(event)
  }
}
