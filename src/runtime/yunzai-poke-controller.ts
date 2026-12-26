export interface PokePolicySnapshot {
  readonly enabled: boolean
  readonly cooldownSeconds: number
  readonly pokeBackProbability: number
  readonly assistantLabel: string
}

export interface PokeControllerOptions {
  readonly policy: () => PokePolicySnapshot
  readonly isMuted: (groupId: string) => Promise<boolean>
  readonly generateReply?: (input: Readonly<{
    readonly groupId: string
    readonly operatorName: string
    readonly assistantLabel: string
  }>) => Promise<string | null>
  readonly random?: () => number
  readonly now?: () => number
}

const FALLBACK_POKE_REPLIES = Object.freeze([
  '别戳啦，有事直接说~',
  '戳我干嘛呀，我在听呢。',
  '哎呀别捅了，再戳要掉毛啦。',
  '在呢在呢，找我啥事？',
  '？（探头）'
])

function scalarId (value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

export function createYunzaiPokeController (options: PokeControllerOptions) {
  const lastGroupPokeMs = new Map<string, number>()
  const random = options.random ?? (() => Math.random())
  const now = options.now ?? (() => Date.now())

  return Object.freeze({
    async handlePoke (event: unknown): Promise<boolean> {
      const ev = event !== null && typeof event === 'object' ? event as Record<string, unknown> : null
      if (ev === null) return false
      const policy = options.policy()
      if (!policy.enabled) return false

      const groupId = scalarId(ev.group_id)
      const targetId = scalarId(ev.target_id)
      const operatorId = scalarId(ev.operator_id ?? ev.user_id)
      const botId = scalarId(ev.self_id ?? (ev.bot as Record<string, unknown> | undefined)?.uin)
      if (groupId === '' || botId === '' || targetId !== botId || operatorId === '' || operatorId === botId) {
        return false
      }
      if (await options.isMuted(groupId)) return false

      const ts = now()
      const cooldownMs = Math.min(Math.max(Math.trunc(policy.cooldownSeconds), 5), 600) * 1_000
      const prev = lastGroupPokeMs.get(groupId) ?? 0
      if (ts - prev < cooldownMs) return false
      if (lastGroupPokeMs.has(groupId)) lastGroupPokeMs.delete(groupId)
      else if (lastGroupPokeMs.size >= 512) {
        const oldest = lastGroupPokeMs.keys().next().value
        if (oldest !== undefined) lastGroupPokeMs.delete(oldest)
      }
      lastGroupPokeMs.set(groupId, ts)

      const sender = ev.sender !== null && typeof ev.sender === 'object'
        ? ev.sender as Record<string, unknown>
        : {}
      const operatorName = [sender.card, sender.nickname]
        .find((v): v is string => typeof v === 'string' && v.trim() !== '')?.trim().slice(0, 32) || '群友'

      let text: string | null = null
      if (options.generateReply !== undefined) {
        try {
          const generated = await options.generateReply({
            groupId,
            operatorName,
            assistantLabel: policy.assistantLabel
          })
          if (typeof generated === 'string' && generated.trim() !== '') {
            text = generated.trim().slice(0, 60)
          }
        } catch {
          text = null
        }
      }
      if (text === null) {
        const idx = Math.floor(random() * FALLBACK_POKE_REPLIES.length) % FALLBACK_POKE_REPLIES.length
        text = FALLBACK_POKE_REPLIES[idx]!
      }

      const group = ev.group !== null && typeof ev.group === 'object'
        ? ev.group as Record<string, unknown>
        : undefined
      if (typeof group?.sendMsg === 'function') {
        await (group.sendMsg as (msg: string) => Promise<unknown>).call(group, text).catch(() => undefined)
      }

      const pokeBackProb = Math.min(Math.max(Number(policy.pokeBackProbability) || 0, 0), 100) / 100
      if (pokeBackProb > 0 && random() < pokeBackProb) {
        const bot = ev.bot !== null && typeof ev.bot === 'object' ? ev.bot as Record<string, unknown> : undefined
        if (typeof group?.pokeMember === 'function') {
          await (group.pokeMember as (uid: string | number) => Promise<unknown>).call(group, Number(operatorId) || operatorId).catch(() => undefined)
        } else if (typeof bot?.sendApi === 'function') {
          await (bot.sendApi as (api: string, params: Record<string, unknown>) => Promise<unknown>)
            .call(bot, 'group_poke', { group_id: Number(groupId) || groupId, user_id: Number(operatorId) || operatorId })
            .catch(() => undefined)
        }
      }
      return true
    }
  })
}
