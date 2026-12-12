import { updateCommandMessage } from './UpdateCommandPolicy.js'
import { groupMateRelease, type LoadedRelease } from './host/loaded-release.js'

export async function handleUpdateCommand (input: Readonly<{
  isMaster: boolean
  reply(message: string): Promise<unknown>
}>, read: () => LoadedRelease | null = groupMateRelease.read): Promise<false> {
  if (!input.isMaster) return false
  const release = read()
  await input.reply(updateCommandMessage({
    isMaster: true,
    version: release?.version ?? '',
    commit: release?.commit ?? null
  })!)
  return false
}
