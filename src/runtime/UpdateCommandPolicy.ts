export function updateCommandMessage (input: Readonly<{
  isMaster: boolean
  version: string
  commit: string | null
}>): string | null {
  if (!input.isMaster) return null
  const release = input.commit !== null && /^[a-f0-9]{40}$/.test(input.commit) &&
    input.version.length <= 64 && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(input.version)
    ? `${input.version}（${input.commit.slice(0, 12)}）` : '未知'
  return `GroupMate 已加载版本：${release}\n` +
    '更新请由维护者完成本地验证，再从 groupmate 分支按受控部署流程发布。\n' +
    '版本与更新说明：https://github.com/Old-Second/GroupMate'
}
