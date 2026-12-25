# 个人长期记忆说明

个人长期记忆、群记忆、群文化与成员/私聊认知画像已统一收敛为单库 `data/memory/cognition.sqlite`（启用 SQLite WAL 限额与 FTS5 `trigram` 检索），默认在私聊和所有群自动开启，无需手动添加或审批。

- 用户发送 `#长期记忆 关闭` 后立即停止本人画像归纳、记忆注入和写入，关闭状态持久化保存在 `cognition.sqlite` 的 `memory_preferences` 表中，跨重启保留；重新参与可发送 `#长期记忆 开启`（自动模式）或 `#长期记忆 开启 仅手动`（仅按显式命令保存，跳过私聊/群自动画像归纳）。
- 群记忆与群文化的开关见[群记忆说明](group-memory.md)。

## 记忆采集与隔离

- 私聊与群聊画像由认知归纳器（`src/runtime/cognition/cognition-service.ts`）按缓冲与夜间窗口（默认北京时间 `03:30`）离线归纳，并严格隔离群聊与私聊作用域，私聊画像不会泄露进群聊。
- 显式保存（`#长期记忆 记住`、AI 工具 `saveNote`）直接写入 `explicit_notes` 并同步 FTS5 `trigram` 索引；召回时经过精简后的不可信资料投影（`dataOnly: true`，剥离冗余哈希与来源数组），并绑定 `authority` 校验防并发失效。
- 旧版双库 `personal-memory.sqlite`（及其词法/抽取旁路库）与 `group-memory-policy.sqlite` 在首次启动时由 `personal-memory-migrator.ts` 以只读方式幂等迁移至 `cognition.sqlite`（跳过墓碑、过期与旧代次记录，完整保留全部手动关闭与仅手动策略），并在事务提交后重命名为 `.migrated-<timestamp>.bak` 备份保留。
- 原锅巴面板中的 `personalMemoryMode`、`personalMemoryRecallTimeoutMs`、`personalMemoryOperationsStatus`、`personalMemoryMaintenanceAction`、`groupMemoryLearningEnabled`、`groupMemoryAutoApprovalEnabled` 与 `groupLearningWhitelistGroups` 已精简移除；真实 `config/config.json` 中若残留这些旧键将保持原样、不再读取。召回条数（`personalMemoryRecallMaxItems`）与 Token 预算（`personalMemoryRecallMaxTokens`）改为即时生效。

## 常用命令

- `#长期记忆` / `#长期记忆 状态`：查看本人开关与模式。
- `#长期记忆 开启` / `#长期记忆 开启 仅手动` / `#长期记忆 关闭`：切换参与模式。
- `#长期记忆 档案`：查看跨群个人画像、本群画像与显式笔记。
- `#长期记忆 记住 <内容>` / `#长期记忆 列表 [1-8]` / `#长期记忆 更正 <编号> <新内容>` / `#长期记忆 续期 <编号> [天数]` / `#长期记忆 遗忘 <编号>` / `#长期记忆 删笔记 <编号>`。
- `#长期记忆 导出`：仅限私聊，私发 JSON 导出文件。
- `#长期记忆 删除全部 确认`：不可逆清空本人画像与个人笔记。

验证入口见 `pnpm run verify:memory` 与 [质量闸门说明](quality-gates.md)。
