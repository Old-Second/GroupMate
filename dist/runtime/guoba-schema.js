import { CONFIGURABLE_TOOL_NAMES } from './tools/tool-availability.js';
function divider(label) {
    return { label, component: 'Divider' };
}
function field(name, label, bottomHelpMessage, component = 'Input', componentProps) {
    return {
        field: name,
        label,
        bottomHelpMessage,
        component,
        ...(componentProps ? { componentProps } : {})
    };
}
const thinkingModeOptions = [
    { label: '默认', value: 'default' },
    { label: '开启', value: 'enabled' },
    { label: '关闭', value: 'disabled' }
];
const reasoningEffortOptions = [
    { label: '默认', value: 'default' },
    { label: 'low', value: 'low' },
    { label: 'medium', value: 'medium' },
    { label: 'high', value: 'high' },
    { label: 'xhigh', value: 'xhigh' },
    { label: 'max', value: 'max' },
    { label: 'ultra', value: 'ultra' }
];
const reasoningEffortHelp = '标准 OpenAI-compatible 支持 low / medium / high / xhigh / max / ultra，DeepSeek 兼容仅支持 low / high / max（medium、xhigh 按 high，ultra 按 max 传递）；默认表示由服务端决定。';
const crossChannelPolicyOptions = [
    { label: '完全不允许', value: 'disabled' },
    { label: '仅机器人主人允许', value: 'master' },
    { label: '所有人允许', value: 'everyone' }
];
export function buildGuobaSchemas({ vitsRoleOptions, voicevoxRoleOptions, azureRoleOptions }) {
    return [
        divider('网络与调试'),
        field('proxy', '代理服务器', '供网络请求和 Chromium 使用的 HTTP 或 SOCKS5 代理地址；普通网络请求立即生效，Chromium 启动参数需重启后生效。'),
        field('defaultTimeoutMs', '默认请求超时毫秒', 'OpenAI-compatible 等普通网络请求的默认超时时间。', 'InputNumber', { min: 1 }),
        field('observabilityLevel', '可观测性级别', '关闭时不采集运行事实并同步清理已保留轨迹；基础模式仅保留脱敏的失败、异常和按「成功轨迹采样率」抽取的成功样本（默认 5%）；诊断模式保留更多脱敏轨迹。Redis 轨迹最长保留 7 天，最多 2048 条且总量硬上限 16 MiB。', 'Select', {
            options: [
                { label: '完全关闭', value: 'off' },
                { label: '基础', value: 'basic' },
                { label: '诊断', value: 'diagnostic' }
            ]
        }),
        field('observationSuccessSampleRate', '成功轨迹采样率', '成功运行保留脱敏轨迹的百分比，范围 0-100，默认 5。失败与取消的运行始终保留，诊断级别保留全部，所以本项只影响成功样本。采样率在运行开始时冻结进该运行的策略，修改后只影响新运行，已有运行的校验不受影响。', 'InputNumber', { min: 0, max: 100 }),
        field('usageAggregationEnabled', '按群与按人用量聚合', '默认开启：在内存窗口里按计费日（北京时间）、按群、按人汇总 Token 与参考费用，供“#GroupMate用量”查看。最多保留 7 天，每天最多 32 个群与 64 个人，超出部分只计溢出次数；查看时按群与按人各最多展开 16 行，其余只报条数。身份不写入指标标签、不落盘、不进 Redis 轨迹，展示时只给掩码尾号；关闭或把可观测性切到完全关闭都会立即清空该窗口。', 'Switch'),
        field('diskLogEnabled', '完整内容落盘日志', '开启后将完整业务内容写入独立落盘日志；最长保留 30 天，单文件 32 MiB 轮转，目录总量硬上限 512 MiB。该日志与 Redis 脱敏可观测轨迹彼此独立，修改后需重启。', 'Switch'),
        field('debug', '调试日志', '独立控制旧业务调试日志，不会改变脱敏观测级别、轨迹采样或清理屏障。', 'Switch'),
        divider('模型与会话'),
        field('toggleMode', '触发方式', 'at 模式仅在机器人被提及时回复；前缀模式使用 #chat 触发。修改后需重启以重建入口规则。', 'Select', {
            options: [
                { label: 'at', value: 'at' },
                { label: '#chat', value: 'prefix' }
            ]
        }),
        field('assistantLabel', '群内名字', '模型使用的自称，也用于主动群聊判断是否有人点名机器人。'),
        field('enablePrivateChat', '允许私聊', '开启后允许用户在 QQ 私聊中触发普通对话。', 'Switch'),
        field('enableRobotAt', '允许真实 @ 群友', '开启后，回复文本中的群成员提及会转换成真正的 QQ @。', 'Switch'),
        field('turnConfirm', '显示正在思考提示', '普通聊天开始后显示一次提示，并在首条进度、审批暂停、终态或最多 8 秒后撤回；主动群聊不显示。', 'Switch'),
        field('apiKey', 'API Key', 'OpenAI-compatible Chat Completions 服务的访问密钥，只会保存到本机真实配置；修改后必须重启，重启前新请求会安全拒绝。', 'InputPassword'),
        field('openAiBaseUrl', 'API Base URL', '填写兼容 Chat Completions 的 /v1 地址，例如 https://api.example.com/v1；修改后必须重启，重启前新请求会安全拒绝。'),
        field('openAiCompatibilityProfile', 'API 兼容配置', '显式选择标准 OpenAI-compatible 或 DeepSeek 方言；不会根据 API 地址或模型名自动猜测。使用 DeepSeek 官方 API 时请选择 DeepSeek；修改后必须重启，重启前新请求会安全拒绝而不会混用两种协议。', 'Select', {
            options: [
                { label: '标准 OpenAI-compatible', value: 'standard' },
                { label: 'DeepSeek', value: 'deepseek' }
            ]
        }),
        field('model', '模型', '填写服务端实际支持的模型 ID，例如 deepseek-flash；留空时使用适配器默认值。'),
        field('promptPrefixOverride', '系统设定', '普通对话使用的系统设定，用于定义身份、语气和回答边界。', 'InputTextArea'),
        field('temperature', '生成温度', '控制普通回复的随机性；服务端不支持时可能忽略该参数。', 'InputNumber', { min: 0, max: 2, step: 0.1 }),
        field('apiStream', '流式响应', '开启 Chat Completions 流式传输；最终 QQ 回复仍由统一展示层发送。', 'Switch'),
        field('apiMaxToken', '最大输出 Token', '单次模型回复允许使用的最大输出 Token 数，范围 1-393216（DeepSeek 文档上限 384K）；群聊回复通常 4096 已足够。输出预留会从上下文预算中扣除。', 'InputNumber', { min: 1, max: 393_216, step: 1 }),
        field('apiContextWindowTokens', '模型上下文窗口 Token', '0 表示使用模型 Profile；未知模型使用 32,768 Token 安全默认值。正整数可缩小或显式放大已知 Profile 的窗口，并为未知标准 OpenAI-compatible 模型声明窗口，在新任务创建时冻结。实际请求预算还会与请求体字节上限取小；1M 需要约 4 MiB 请求体。修改后必须重启。', 'InputNumber', { min: 0, max: 16_777_216, step: 1 }),
        field('apiThinkingMode', '思考模式', '向支持该扩展的 OpenAI-compatible 服务传递 thinking.type。默认不主动开启思考：DeepSeek 兼容会显式传 disabled（官方默认是开启且 effort=high，会显著增加费用与延迟），标准 OpenAI-compatible 不传该参数、由服务端决定。', 'Select', { options: thinkingModeOptions }),
        field('apiReasoningEffort', '思考强度', `向支持该扩展的模型传递 reasoning_effort；${reasoningEffortHelp}`, 'Select', { options: reasoningEffortOptions }),
        field('forwardReasoning', '转发思考过程', '将兼容服务返回的 reasoning_content 以转发消息展示；可能增加消息数量并暴露模型推理文本。', 'Switch'),
        field('forwardToolDetails', '转发工具执行详情', '以转发消息展示脱敏后的工具名、参数和结果摘要；仍可能暴露用户输入、任务目标和执行结果，群聊中请按需开启。', 'Switch'),
        field('openAiForceUseReverse', '强制保留自定义 API 地址', '开启后即使设置了代理或环境可直连，也始终使用上方自定义 API Base URL。', 'Switch'),
        field('enableGroupContext', '读取群聊上下文', '将近期群聊记录加入模型上下文；会增加 Token 消耗并向模型服务发送相关消息内容。', 'Switch'),
        field('groupContextLength', '群聊上下文条数', '最多读取的近期群消息数量；越大越消耗 Token。', 'InputNumber', { min: 0 }),
        field('groupContextTip', '群聊上下文提示词', '读取群聊记录时附加给模型的说明，用于强调身份区分和上下文使用方式。', 'InputTextArea'),
        field('groupMerge', '群会话合并', '开启后同一群成员共享模型会话；关闭后按群和用户隔离。', 'Switch'),
        field('hostImageLinkRefresh', '历史图片链接续签', '重放会话历史里的图片时，用宿主当前的签名参数换掉捕获时那一份。QQ 图片链接的签名约 57 分钟轮换一次，不续签会让整条请求被模型服务判为格式错误。关闭后历史图片按捕获时的链接原样重放，超过 10 分钟的会只保留文字。修改后需重启。', 'Switch'),
        field('lazyHistoryImages', '历史图片懒加载（省流稳缓存）', '开启后仅当轮直接发送图片给模型，历史轮次图片只保留轻量文字标记，显著降低视觉 Token 消耗、避免旧图链接过期并稳住前缀缓存；需要时模型可按需调用 imageCaption 识图。修改后需重启。', 'Switch'),
        field('maxVisionImageDimension', '视觉识别图片边长上限（px）', '内置视觉识图与表情包本地编码的宽高上限（默认 2048，范围 512–4096），避免 4K 超长截图撑爆 Token 或被上游拒收。', 'InputNumber', { min: 512, max: 4096, step: 64 }),
        field('messageDebounceMs', '连续消息防抖聚合毫秒', '同会话同用户在窗口内连发多条非命令普通消息时自动合并为一轮回复（默认 2000，设为 0 关闭）。', 'InputNumber', { min: 0, max: 8000, step: 200 }),
        field('naturalBubbleSplit', '短聊自然分段气泡', '开启后对短口语回复（24～240 字，无代码块/列表/链接）按句安全拆成 2～3 条短气泡发出，保护成对括号和引号；长回复保持单条。', 'Switch'),
        field('hostImageLinkProbeBudgetMs', '历史图片存活探测预算', '续签后仍可能遇到宿主已经删除的图片文件，这类链接会一直让请求失败。这里是每次请求用于确认历史图片是否还在的总时间预算，范围 0 到 3000 毫秒；默认 500，0 表示不探测。超出预算就按可用处理，不影响回复。修改后需重启。', 'InputNumber', { min: 0, max: 3_000, step: 50 }),
        field('conversationPreserveTime', '会话保留秒数', 'Redis 会话过期时间；大于 0 时按秒过期，0 表示不设置自动过期。', 'InputNumber', { min: 0 }),
        divider('上下文压缩'),
        field('contextCompactionEnabled', '启用会话压缩', '开启后会话历史超过触发比例时折叠为摘要；关闭后按原始消息保留，直到字节或条目硬上限。关闭会显著增加每轮请求体积与费用。', 'Switch'),
        field('contextCompactionTriggerPercent', '压缩触发比例（%）', '会话历史占可用输入预算的比例达到该值时触发压缩，范围 1-99，默认 65。可用输入预算 = 模型窗口 - 输出预留 - 工具预留 - 安全余量。比例越高，压缩越少、缓存更稳定，但每次请求更大。', 'InputNumber', { min: 1, max: 99, step: 1 }),
        field('contextCompactionTriggerTokens', '压缩触发 Token 上限', '会话历史达到该绝对 Token 数时触发压缩，0 表示改为使用上方比例。用于「窗口 1M、256k 触发」这类组合：声明大窗口获得缓存与余量，同时把折叠点固定在 262144。Token 按请求规划同一套 bytes/4 估算，不是服务商计数。', 'InputNumber', { min: 0, max: 16_777_216, step: 1024 }),
        field('contextCompactionKeepPercent', '压缩后保留比例（%）', '压缩时保留最近原文的比例，范围 1-98，默认 35；基数是压缩前实际存在的历史，而不是模型窗口，所以「保留 35%」在 32k 和 1M 窗口下含义一致。比例越高保留原文越多，但压缩后更早再次触发；接近 100% 会导致频繁重写前缀。', 'InputNumber', { min: 1, max: 98, step: 1 }),
        field('contextCompactionSummaryMaxChars', '历史摘要字符上限', '滚动摘要在上下文中保留的最大字符数，范围 200-20000，默认 2400。摘要按每条消息的首尾节选生成，不会发起额外的模型请求；触发点越大，应相应放大，例如 256k 触发配 16000。', 'InputNumber', { min: 200, max: 20_000, step: 100 }),
        field('contextPrefixCacheIdleMinutes', '前缀缓存空闲分钟', '会话空闲超过该时长后，视为供应商前缀缓存已失效，并借机提前压缩；范围 0-43200，0 表示使用默认 360 分钟。缓存已冷时重写前缀不额外损失命中率。', 'InputNumber', { min: 0, max: 43_200, step: 30 }),
        field('contextCompactionMinReclaimTokens', '提前压缩最小回收 Token', '缓存空闲提前压缩时，至少能回收多少 Token 才值得重写前缀；范围 0-1000000，默认 1024。设置过小会产生收益甚微的压缩。', 'InputNumber', { min: 0, max: 1_000_000, step: 256 }),
        divider('群聊参与'),
        field('initiativeChatGroups', '定时主动聊天群', '定时发送主动话题的群号列表，使用逗号、分号、竖线或空格分隔。'),
        field('helloProbability', '主动聊天触发概率', '每次定时任务实际发送主动消息的概率，单位为百分比。', 'InputNumber', { min: 0, max: 100 }),
        field('helloInterval', '主动聊天间隔小时', '定时任务在 7:00 到 23:00 之间使用的小时步长；修改后需重启以重建任务。', 'InputNumber', { min: 1, max: 24 }),
        field('greetingDailyPerGroup', '定时问候每群每日上限', '每个机器人在同一群 24 小时内最多发起 8 次定时问候，默认 2 次，设为 0 停止定时问候。生成前计次，发送失败不退回。', 'InputNumber', { min: 0, max: 8 }),
        field('proactiveHourlyGlobal', '主动聊天每小时全局上限', '随机接话与定时问候共用最近 1 小时的额度，所有群合计最多 30 次。设为 0 同时停用两者。点名、命令和预约提醒不扣次。', 'InputNumber', { min: 0, max: 30 }),
        field('helloPrompt', '主动打招呼提示词', '定时主动聊天时用于生成短消息的提示词。', 'InputTextArea'),
        field('helloUseGroupContext', '主动聊天结合群聊', '开启后主动聊天会读取最近群聊记录来承接当前话题；条数取“群聊上下文条数”且最多 20 条，该值为 0 时不读取。读取失败或关闭时退回普通开场。记录只作为不可信聊天数据使用，仍会增加 Token 消耗。', 'Switch'),
        field('enableBYM', '开启随机参与群聊', '按概率观察普通群消息并自然参与，固定使用当前 OpenAI-compatible API。', 'Switch'),
        field('bymRecognizeLeadingAlias', '识别句首称呼', '开启后，消息以 Yunzai 机器人别名或助手称呼开头时视为明确点名并触发回复；关闭后句中、句尾称呼仍会触发。', 'Switch'),
        field('participationMode', '群参与策略', '默认保持现有策略；影子模式只记录比对；受控参与仅对下方指定群生效，支持点名和同人续问，未启用冷启动随机插话。', 'Select', { options: [{ label: '现有策略', value: 'legacy' }, { label: '影子比对', value: 'shadow' }, { label: '受控参与', value: 'active' }] }),
        field('participationActiveGroups', '受控参与试点群', '仅这些群使用受控参与；空列表不启用任何新群。仍服从随机参与开关、禁用群和现有权限。', 'GTags', { allowAdd: true, closable: true }),
        field('bymRate', '随机参与触发概率', '每条符合条件的群消息触发随机参与的概率，单位为百分比。', 'InputNumber', { min: 0, max: 100 }),
        field('bymSmartGateEnabled', '随机参与智能门控', '开启后未点名的随机参与候选消息先经轻量判断，再决定回复、贴表情或安静跳过（失败默认跳过，减少尬聊刷屏）。', 'Switch'),
        field('bymCooldownSeconds', '随机参与礼貌冷却（秒）', '同一群主动插话或贴表情后的冷却时间（默认 45，范围 0–600）；被直接点名不受冷却限制。', 'InputNumber', { min: 0, max: 600 }),
        field('bymGateSampleRate', '智能门控预筛采样率（%）', '未点名消息进入轻量判断前的抽样比例（默认 35，0–100）。', 'InputNumber', { min: 0, max: 100 }),
        field('bymGateModel', '智能门控专用轻量模型', '可选：留空时复用主对话模型；填写后用该模型做低成本参与判断。', 'Input'),
        field('bymDisableGroup', '随机参与禁用群', '这些群不会触发随机参与；输入群号标签。', 'GTags', { allowAdd: true, closable: true }),
        field('bymThinkingMode', '随机参与思考模式', '随机参与请求单独使用的 thinking.type。默认不主动开启思考：DeepSeek 兼容会显式传 disabled（官方默认是开启且 effort=high），标准 OpenAI-compatible 不传该参数。', 'Select', { options: thinkingModeOptions }),
        field('bymReasoningEffort', '随机参与思考强度', `随机参与请求单独使用的 reasoning_effort；${reasoningEffortHelp}`, 'Select', { options: reasoningEffortOptions }),
        field('bymPreset', '随机参与额外设定', '附加到随机参与系统提示后的角色或群聊风格设定。', 'InputTextArea'),
        field('bymFuckList', '反击触发词', '命中任一词时启用反击设定；使用标签或分隔符输入。', 'GTags', { allowAdd: true, closable: true }),
        field('bymFuckBlacklist', '反击豁免 QQ', '这些 QQ 号不会触发反击，但仍可触发普通随机参与。', 'GTags', { allowAdd: true, closable: true }),
        field('bymFuckPrompt', '反击行为设定', '命中反击触发词时附加的系统设定；内容会直接影响模型语气。', 'InputTextArea'),
        field('bymFuckRecall', '自动撤回反击回复', '开启后只撤回随机参与产生的反击回复，不撤回用户消息或普通错误提示。', 'Switch'),
        field('bymFuckRecallTime', '反击回复撤回秒数', '反击回复成功发送后等待多少秒撤回。', 'InputNumber', { min: 1, max: 3600 }),
        field('enablePokeReply', '响应群内戳一戳', '开启后被群友戳一戳时短句回应（受群静音与冷却限制）。', 'Switch'),
        field('pokeCooldownSeconds', '戳一戳回应冷却（秒）', '同一群两次戳一戳回应的最小间隔（默认 30，范围 5–600）。', 'InputNumber', { min: 5, max: 600 }),
        field('pokeBackProbability', '戳一戳反戳概率（%）', '回应戳一戳后顺手反戳对方的概率（默认 30，0–100）。', 'InputNumber', { min: 0, max: 100 }),
        field('groupReportEnabled', '群聊日报与每日总结', '开启后支持 #群聊日报 / #群聊总结 / #群聊报告，并在每日设定小时约 50 分自动推送（单群可用 #群聊日报 关闭）。', 'Switch'),
        field('groupReportAutoHour', '群聊日报自动推送小时（北京时间）', '默认 23 点（即 23:50 左右自动推送当日统计与总结，范围 0–23；当日消息不足 15 条自动跳过）。', 'InputNumber', { min: 0, max: 23 }),
        field('groupReportWhitelistGroups', '群聊日报自动推送白名单群', '空列表表示默认允许所有群；填入群号后仅白名单内的群默认开启自动日报（仍受单群开关控制）。', 'GTags', { allowAdd: true, closable: true }),
        field('atMeTrackerEnabled', '谁艾特我记录追踪', '开启后在群内被动记录 @ 提及（保留 7 天、每人最多 20 条），支持“谁艾特我”和“清除艾特数据”。', 'Switch'),
        divider('长期记忆'),
        field('personalMemoryMode', '长期记忆模式', '默认自动：私聊和所有群默认注入个人记忆与群记忆，普通回复成功后记录可信的稳定本人事实，不需要用户审批。用户发送“#长期记忆 关闭”停止本人参与；群管理员发送“#群记忆 关闭”或“#群文化 关闭”停止当前群，关闭状态跨重启保留。显式模式只处理主动管理命令；影子候选不用于回答；完全关闭停用全部长期记忆。抽取产生独立模型用量，修改后需重启。', 'Select', {
            options: [
                { label: '完全关闭', value: 'off' },
                { label: '仅显式管理', value: 'explicit' },
                { label: '影子候选', value: 'shadow' },
                { label: '自动记录', value: 'automatic' }
            ]
        }),
        field('semanticSummaryGroups', '历史摘要试点群', '空列表表示关闭，最多64群，仅按用户隔离的群会话。上下文不足时选择历史原文证据，每轮至多增加一次模型请求；来源失效时拒绝，摘要失败时使用节选。修改后需重启。', 'GTags', { allowAdd: true, closable: true }),
        field('personalMemoryRecallMaxItems', '单次召回条数上限', '每次请求最多注入的个人记忆条数，范围 1 到 12；默认 6。修改后需重启。', 'InputNumber', { min: 1, max: 12, step: 1 }),
        field('personalMemoryRecallMaxTokens', '单次召回 Token 上限', '每次请求中个人记忆正文的独立 Token 预算，范围 1 到 2400；默认 1200，仍受总上下文预算约束。修改后需重启。', 'InputNumber', { min: 1, max: 2_400, step: 1 }),
        field('personalMemoryRecallTimeoutMs', '单次召回超时毫秒', '个人记忆检索超时，范围 1 到 500 毫秒；默认 150，超时会无记忆继续普通回复。群成员身份核验走宿主接口，有独立预算，不占用这里的时间。修改后需重启。', 'InputNumber', { min: 1, max: 500, step: 1 }),
        field('personalMemoryOperationsStatus', '长期记忆运行状态', '只读取当前已装配实例的有界计数，不会初始化 SQLite、Redis、worker、timer 或外部服务，也不会显示记忆正文和查询内容。', 'InputTextArea', { disabled: true }),
        field('personalMemoryMaintenanceAction', '长期记忆维护动作', '保存时可执行完整性校验或重建可派生的词法索引；动作不会删除 canonical 记忆，关闭模式下不会初始化存储或执行维护。', 'Select', {
            options: [
                { label: '不执行', value: 'none' },
                { label: '校验完整性', value: 'verify' },
                { label: '重建词法索引', value: 'rebuild_lexical' }
            ]
        }),
        field('conversationPreferencesEnabled', '个人对话偏好', '默认开启：用户可用“#对话偏好”设置机器人回复本人时的称呼、语气（活泼、温柔、正式、冷静）和详略（简短、详细）。偏好只在本人的普通对话中作为不可信资料注入当前请求附近，不进入系统设定，也不影响随机参与、他人对话、人设、群规则和工具权限；称呼经长度、换行、指令式写法和输入/输出屏蔽词检查。关闭后立即停止注入和新设置，已存偏好保留，用户仍可查看和清除。', 'Switch'),
        field('groupMemoryLearningEnabled', '群记忆自动候选', '默认开启，仅在长期记忆为影子或自动模式时运行：每群攒够 20 条纯文字消息（至少 2 人发言）后抽取一次，每群至少间隔 30 分钟、每天最多 3 次，全部群每天最多 30 次。只生成关于本群整体的规则、共同偏好、语言约定、梗说明和群体事实候选，不收个人信息、单人观点、玩笑和临时安排。出现新候选时机器人在群里公示一次（每群每天最多 3 次），群管理员用“#群记忆 通过 1 3”“#群记忆 通过 全部”“#群记忆 拒绝 全部”审核；7 天未处理自动过期，每群最多 8 条待审自动候选。群管理员“#群记忆 关闭”“#群文化 关闭”同样停止自动候选。每次抽取是一次额外模型调用，用量单独记录。修改后立即生效。', 'Switch'),
        field('groupMemoryAutoApprovalEnabled', '自动候选静默自动生效', '默认开启，需要先开启“群记忆自动候选”：自动发现且无冲突的群记忆/群文化候选直接静默生效，不再向群内发送 24 小时公示刷屏；群管理员仍可随时用“#群记忆 列表 / 遗忘 / 关闭”查看或撤销。关闭后退回人工审核，每条候选都要管理员明确通过。标注“与已有记录相近”的候选及成员手动提议的候选仍需人工确认。修改后立即生效。', 'Switch'),
        field('aiHeavyFeatureWhitelistGroups', 'AI 高消耗功能通用白名单群', '空列表表示不限制所有群；填入群号后（最多 128 群），仅白名单内的群启用「群认知归纳」「群表情打标与发图」「群记忆自动学习」三项额外消耗 AI 额度的后台功能。各功能下方的独立白名单若非空则会覆盖此处设置。修改后立即生效。', 'GTags', { allowAdd: true, closable: true }),
        field('groupLearningWhitelistGroups', '群记忆自动学习独立白名单群', '空列表表示继承上方的「AI 高消耗功能通用白名单群」（两者均空则不限群）；填入群号后仅对这些群单独开启群记忆/群文化后台提取。修改后立即生效。', 'GTags', { allowAdd: true, closable: true }),
        divider('群认知档案与笔记'),
        field('cognitionDigestEnabled', '群认知档案与显式记事', '默认开启：按群离线攒批归纳群概况、群文化/热梗、近期话题及活跃成员画像，作为轻量核心档案稳定注入对话；同时支持 AI 响应“记住/以后叫我…”显式记事工具。遵循“#群记忆 关闭”与“#长期记忆 关闭”。修改后立即生效。', 'Switch'),
        field('cognitionWhitelistGroups', '群认知档案独立白名单群', '空列表表示继承「AI 高消耗功能通用白名单群」（两者均空则不限群）；填入群号后仅对这些群单独开启群认知缓冲、自动归纳与档案注入。修改后立即生效。', 'GTags', { allowAdd: true, closable: true }),
        field('cognitionDigestMaxMessages', '单群攒批触发归纳消息数', '默认 500 条（20～2000），单群缓冲消息达到该条数后立即触发一次离线归纳。修改后立即生效。', 'InputNumber', { min: 20, max: 2000 }),
        field('cognitionDigestNightlyHour', '每日夜间归纳时间（北京时间小时）', '默认 3 点（即凌晨 03:30，范围 0～23），仅对当日有足够新消息的群执行一次归纳，空闲群不发起请求。修改后立即生效。', 'InputNumber', { min: 0, max: 23 }),
        field('cognitionDigestMinMessages', '夜间归纳最少消息门槛', '默认 15 条（1～200），夜间窗口仅处理缓冲消息不少于该条数的群。修改后立即生效。', 'InputNumber', { min: 1, max: 200 }),
        field('cognitionGroupProfileMaxChars', '单群认知档案字数上限', '默认 600 字（100～1500），控制常驻群概况/群文化/话题摘要长度。修改后立即生效。', 'InputNumber', { min: 100, max: 1500 }),
        field('cognitionMemberProfileMaxChars', '单人画像字数上限', '默认 280 字（80～600），控制活跃成员本群画像长度。修改后立即生效。', 'InputNumber', { min: 80, max: 600 }),
        field('cognitionMaxNotesPerScope', '单作用域显式笔记上限（条）', '默认 40 条（5～200），个人笔记与各群笔记独立计数，超限淘汰最久未更新条目。修改后立即生效。', 'InputNumber', { min: 5, max: 200 }),
        divider('群表情包学习与发图'),
        field('stickerLearningEnabled', '群表情包学习与发图', '默认开启：被动采集群聊动画表情（不收普通照片），出现达到门槛后攒批异步视觉打标，AI 在群聊中可按语境自由检索并发送合规表情包；不合规表情保留入库但不使用。群管理员可用“#群表情 关闭/清空/删除”管理本群。修改后立即生效。', 'Switch'),
        field('stickerWhitelistGroups', '群表情包独立白名单群', '空列表表示继承「AI 高消耗功能通用白名单群」（两者均空则不限群）；填入群号后仅对这些群单独开启偷图采集、视觉打标与表情发送。修改后立即生效。', 'GTags', { allowAdd: true, closable: true }),
        field('stickerPoolScope', '表情池共享范围', 'global 为全局共享池（本群出现过的优先加权），group 为仅限本群使用。修改后立即生效。', 'Select', {
            options: [
                { label: '全局共享（本群优先）', value: 'global' },
                { label: '仅本群隔离', value: 'group' }
            ]
        }),
        field('stickerMaxFileSizeMiB', '单张表情体积上限（MiB）', '默认 10 MiB（1～32），超出不采集；流式落盘计算哈希。修改后立即生效。', 'InputNumber', { min: 1, max: 32 }),
        field('stickerMaxCount', '表情池最大张数', '默认 5000 张（10～50000），超出按最久未用且低频优先淘汰（保留已拦截记录防重复打标）。修改后立即生效。', 'InputNumber', { min: 10, max: 50000 }),
        field('stickerMaxDiskMiB', '表情池最大磁盘占用（MiB）', '默认 1536 MiB（16～8192）。修改后立即生效。', 'InputNumber', { min: 16, max: 8192 }),
        field('stickerPendingTtlDays', '低频待达标表情保留天数', '默认 14 天（1～365），长期未达打标阈值的低频表情到期自动清理文件释放磁盘。修改后立即生效。', 'InputNumber', { min: 1, max: 365 }),
        field('stickerTagMinSightings', '触发打标最少出现次数', '默认 3 次（1～50），同一表情累计出现达到次数后才进入异步视觉打标队列。修改后立即生效。', 'InputNumber', { min: 1, max: 50 }),
        field('stickerTagBatchSize', '攒批触发打标张数（全群合并）', '默认 32 张（1～64），所有群来源合并计数，待打标队列达到该张数后立即触发打标（每次视觉请求最多打包 8 张自动分片）。修改后立即生效。', 'InputNumber', { min: 1, max: 64 }),
        field('stickerTagBatchIntervalSeconds', '未满批定时打标间隔（秒）', '默认 3600 秒（1 小时，范围 60～86400），队列非空且未满一批时到点刷出标注；队列为空时不发起任何请求。修改后立即生效。', 'InputNumber', { min: 60, max: 86400 }),
        field('stickerTagDailyLimit', '每日视觉打标上限（张）', '默认 1000 张（1～10000）。修改后立即生效。', 'InputNumber', { min: 1, max: 10000 }),
        field('stickerSendCooldownSeconds', '单群发表情冷却（秒）', '默认 180 秒（0～86400），防止 AI 连续刷表情包。修改后立即生效。', 'InputNumber', { min: 0, max: 86400 }),
        field('stickerSendDailyLimitPerGroup', '单群每日发表情上限（张）', '默认 50 张（1～500）。修改后立即生效。', 'InputNumber', { min: 1, max: 500 }),
        field('stickerSearchLimit', '单次检索返回候选上限', '默认 5 张（1～10）。修改后立即生效。', 'InputNumber', { min: 1, max: 10 }),
        divider('工具与搜索'),
        field('disabledTools', '隐藏指定工具', '填入工具名，例如 searchVideo；下一次请求生效。用于停用故障服务或不需要的能力，移除后恢复发现。', 'Select', {
            mode: 'multiple', options: CONFIGURABLE_TOOL_NAMES.map(value => ({ label: value, value }))
        }),
        field('toolPolicyProfile', '工具权限策略', '兼容模式在通过运行时权限校验后执行；安全与严格模式中需要审批的操作会拒绝执行，不会生成旧口令；新的风险分级审批将在新运行引擎接入后启用。', 'Select', {
            options: [
                { label: '兼容', value: 'compatible' },
                { label: '安全', value: 'safe' },
                { label: '严格', value: 'strict' }
            ]
        }),
        field('toolApprovalTtlSeconds', '审批有效秒数', '为新审批流程预留的有效时间，范围 30 到 300 秒；当前旧运行器不生成审批口令。', 'InputNumber', { min: 30, max: 300 }),
        field('toolPrivateSendPolicy', '工具发起私聊权限', '控制谁能通过工具向明确指定的 QQ 用户发起私聊；所有人允许仍要求当前请求给出精确目标和明确发送意图，修改对下一次运行生效。', 'Select', {
            options: crossChannelPolicyOptions
        }),
        field('toolCrossGroupSendPolicy', '工具跨群发送权限', '控制谁能通过工具向明确指定的其他群发送消息；所有人允许仍要求当前请求给出精确目标和明确发送意图，修改对下一次运行生效。', 'Select', {
            options: crossChannelPolicyOptions
        }),
        field('enableToolVideoDownload', '允许下载并发送视频', '开启后视频工具可以下载并上传文件；关闭时只发送信息和链接。', 'Switch'),
        field('toolVideoMaxMB', '视频下载上限 MB', '视频工具允许下载的单文件大小上限；当前为保护低内存部署机，硬上限为 8 MB。', 'InputNumber', { min: 1, max: 8 }),
        field('serpSource', '网页搜索来源', 'Bing Web Search 已退役，推荐使用 DeepSeek 或 Tavily；兼容公益源不保证可用性和长期维护。', 'Select', {
            options: [
                { label: 'DeepSeek Search', value: 'deepseek' },
                { label: 'Tavily', value: 'tavily' },
                { label: 'Bing Web Search（已退役）', value: 'azure' },
                { label: '兼容公益源', value: 'ikechan8370' }
            ]
        }),
        field('deepseekToolsApiKey', 'DeepSeek 工具 API Key', '可选：独立覆盖 DeepSeek Search/Fetch/ASR/TTS/OCR 接口密钥；留空且主 API 为 api.deepseek.com 时自动复用主 API Key。非 DeepSeek 代理地址不会转发主 Key。', 'InputPassword'),
        field('deepseekToolsBaseUrl', 'DeepSeek 工具服务地址', '可选：覆盖 DeepSeek 工具接口 HTTPS 根地址，默认 https://api.deepseek.com。'),
        field('preferDeepSeekFetch', '优先使用 DeepSeek 网页抓取', '开启后 website 工具优先走 DeepSeek /v1/tools/fetch 获取渲染后 Markdown；关闭时先直抓，遇反爬或 JS 空壳自动兜底。', 'Switch'),
        field('enableVoiceAsr', '入站语音条转文字（DeepSeek ASR）', '开启且 DeepSeek 工具可用时，对点名/私聊及引用的 QQ 语音条自动转写为文字，不扫描群内无关闲聊语音。', 'Switch'),
        field('enableDeepSeekOcr', '启用 DeepSeek OCR', '开启且 DeepSeek 工具可用时，#ocr 与图片 OCR 优先使用 /v1/tools/ocr（并支持 readDocument 读取群内 PDF/Office/图片文件）。', 'Switch'),
        field('tavilyApiKey', 'Tavily API Key', '用于网页搜索和图片搜索。获取或管理 Key：https://app.tavily.com/home', 'InputPassword'),
        field('azSerpKey', 'Bing Web Search Key（已退役）', '仅兼容旧配置；Bing Search API 已于 2025-08-11 退役，无法新申请，建议改用 Tavily。微软公告：https://learn.microsoft.com/en-us/lifecycle/announcements/bing-search-api-retirement', 'InputPassword'),
        field('imageSearchSource', '图片搜索来源', '选择图片搜索工具使用的后端；自动模式会按已配置密钥选择。', 'Select', {
            options: [
                { label: '自动', value: 'auto' },
                { label: 'Tavily', value: 'tavily' },
                { label: 'Brave', value: 'brave' },
                { label: '兼容公益源', value: 'ikechan8370' }
            ]
        }),
        field('braveSearchApiKey', 'Brave Search API Key', '用于图片搜索。获取或管理 Key：https://api-dashboard.search.brave.com/app/keys', 'InputPassword'),
        field('amapKey', '高德地图 Key', '用于地图和天气工具，请创建“Web 服务”类型 Key：https://lbs.amap.com/api/webservice/guide/create-project/get-key', 'InputPassword'),
        field('githubAPIKey', 'GitHub Token', '可选，用于提高 GitHub 工具的 API 限额；请生成最小权限、设置有效期的 Token：https://github.com/settings/personal-access-tokens', 'InputPassword'),
        field('extraUrl', '额外工具服务地址', 'OCR、图片处理等扩展工具使用的兼容服务根地址，需自行部署；搭建参考：https://github.com/ikechan8370/chatgpt-plugin-extras'),
        divider('权限与内容安全'),
        field('whitelist', '对话白名单', '支持群号、^QQ号或群号^QQ号；存在白名单时，只有匹配项可以使用普通对话。'),
        field('blacklist', '对话黑名单', '格式与白名单相同；白名单匹配优先于黑名单。'),
        field('promptBlockWords', '输入屏蔽词', '用户输入包含任一词时拒绝请求；使用逗号、分号或竖线分隔，短语中的空格会保留。', 'InputTextArea'),
        field('blockWords', '输出屏蔽词', '模型回复包含任一词时不发送；使用逗号、分号或竖线分隔，短语中的空格会保留。', 'InputTextArea'),
        field('imgOcr', '聊天图片 OCR', '普通对话同时包含图片时，尝试读取图片文字并加入模型输入。', 'Switch'),
        divider('回复与图片'),
        field('quoteReply', '引用触发消息', '回复时引用用户原消息；最终表现取决于当前 QQ 适配器和消息类型。', 'Switch'),
        field('defaultUsePicture', '默认图片回复', '将普通模型回复默认渲染成图片发送。', 'Switch'),
        field('autoUsePicture', '长回复自动转图片', '文字超过阈值时自动改用图片回复。', 'Switch'),
        field('autoUsePictureThreshold', '图片回复字数阈值', '开启长回复自动转图片后，达到该字符数触发图片渲染。', 'InputNumber', { min: 1 }),
        field('chatViewWidth', '图片回复宽度', '聊天回复图片的渲染视口宽度。', 'InputNumber', { min: 320 }),
        field('toneStyle', '图片回复风格', '本机 Chromium 聊天图片使用的风格；支持 Creative、Balanced 和 Precision，其他值按 Creative 处理。远端安全渲染保持固定外观。'),
        field('chatViewBotName', '图片中的机器人名称', '覆盖本机 Chromium 聊天图片显示的机器人名称；留空时依次使用助手称呼和 GroupMate。远端安全渲染固定显示 GroupMate。'),
        field('cloudDPR', '图片渲染 DPR', '图片渲染设备像素比；数值越高越清晰，也越消耗内存。', 'InputNumber', { min: 0.5, max: 4, step: 0.1 }),
        field('closeBrowserAfterRender', '图片渲染后释放 Chromium', '降低常驻内存；独占浏览器会关闭，共享浏览器只断开连接，下一次渲染会稍慢。', 'Switch'),
        field('headless', 'Chromium 无头模式', '控制插件自启 Chromium 时是否使用无头模式；连接共享浏览器时可能不生效，修改后需重启。', 'Switch'),
        field('chromePath', 'Chromium 路径', '留空时使用 Puppeteer 默认 Chromium；填写可执行文件绝对路径可指定本机浏览器，修改后需重启。'),
        field('chromeTimeoutMS', 'Chromium 超时毫秒', '页面加载和图片渲染使用的浏览器超时时间。', 'InputNumber', { min: 1 }),
        divider('渲染服务与外观'),
        field('viewHost', '独立渲染服务地址', '可选的完整渲染服务 URL；填写后聊天图片缓存和页面请求会发往该地址。'),
        field('cloudRender', '公开本机渲染资源', '将本机渲染地址替换为外部可访问地址；需要正确配置端口、防火墙和 serverHost。', 'Switch'),
        field('serverHost', '本机服务外部主机', '旧管理和云渲染对外访问的 host[:port]，不要填写 http:// 前缀。'),
        field('serverPort', '旧管理与渲染服务端口', 'Fastify 旧管理和本地渲染服务监听端口；修改后需重启。', 'InputNumber', { min: 1, max: 65535 }),
        field('showQRCode', '图片显示访问二维码', '在渲染图片中加入缓存页面二维码；二维码可能让持有者访问对应的渲染内容。', 'Switch'),
        field('enableToolbox', '旧管理面板（已退役）', '旧 Fastify 管理面板已退役（此前启动会增加端口、文件监听和内存占用），请改用原生锅巴管理；配置仅保留兼容，不再启动旧服务。修改后需重启。', 'Switch', { disabled: true }),
        field('groupAdminPage', '允许群内获取旧面板地址', '开启后可在群聊中获取旧管理面板地址；关闭时仅允许私聊获取。', 'Switch'),
        field('live2d', '图片显示 Live2D（暂不可用）', '新安全图片链尚未接入可审计的独立 Live2D renderer；当前固定降级为无装饰图片，配置保留但不可编辑。', 'Switch', { disabled: true }),
        field('live2dModel', 'Live2D 模型路径（暂不可用）', '配置仅为后续独立 Live2D renderer 保留，当前不会加载；真实配置中的原值不会被删除。', 'Input', { disabled: true }),
        field('live2dOption_scale', 'Live2D 缩放（暂不可用）', '配置仅为后续独立 Live2D renderer 保留。', 'InputNumber', { min: 0, disabled: true }),
        field('live2dOption_positionX', 'Live2D 横向位置（暂不可用）', '配置仅为后续独立 Live2D renderer 保留。', 'InputNumber', { disabled: true }),
        field('live2dOption_positionY', 'Live2D 纵向位置（暂不可用）', '配置仅为后续独立 Live2D renderer 保留。', 'InputNumber', { disabled: true }),
        field('live2dOption_rotation', 'Live2D 旋转角度（暂不可用）', '配置仅为后续独立 Live2D renderer 保留。', 'InputNumber', { disabled: true }),
        field('live2dOption_alpha', 'Live2D 透明度（暂不可用）', '配置仅为后续独立 Live2D renderer 保留。', 'InputNumber', { min: 0, max: 1, step: 0.1, disabled: true }),
        divider('语音回复'),
        field('defaultUseTTS', '默认语音回复', '将普通模型回复默认转换为语音；可通过聊天命令临时切换。', 'Switch'),
        field('alsoSendText', '语音同时发送文字', '语音回复之外同时发送文字内容，便于音质不佳时阅读。', 'Switch'),
        field('ttsMode', '语音来源', '选择 DeepSeek TTS、VITS、Microsoft Azure TTS 或 VoiceVox 作为语音合成后端。', 'Select', {
            options: [
                { label: 'DeepSeek TTS', value: 'deepseek' },
                { label: 'VITS', value: 'vits-uma-genshin-honkai' },
                { label: '微软 Azure TTS', value: 'azure' },
                { label: 'VoiceVox', value: 'voicevox' }
            ]
        }),
        field('deepseekTTSSpeaker', 'DeepSeek 默认音色', 'DeepSeek TTS 默认声线：stella（女声）或 tide（男声）。', 'Select', {
            options: [
                { label: 'stella（女声）', value: 'stella' },
                { label: 'tide（男声）', value: 'tide' }
            ]
        }),
        field('ttsRegex', '语音过滤正则', '语音合成前移除匹配内容，格式为 /表达式/标志；无效表达式会按不过滤处理。'),
        field('ttsAutoFallbackThreshold', '语音转文字阈值', '回复超过该字符数时跳过语音生成并回退为文字，避免长音频和高资源占用。', 'InputNumber', { min: 1 }),
        field('cloudTranscode', '云端 Silk 转码地址', '可选的自建 Silk 转码服务；留空时直接交给当前 QQ 适配器处理。'),
        field('cloudMode', '云端转码传输模式', '远程 URL 使用链接模式；本地文件或不能被转码服务访问的音频使用文件模式。', 'Select', {
            options: [
                { label: '链接', value: 'url' },
                { label: '文件', value: 'file' }
            ]
        }),
        field('defaultTTSRole', 'VITS 默认角色', 'VITS 语音回复默认使用的角色；随机会在当前角色列表中选择。', 'Select', { options: vitsRoleOptions }),
        field('ttsSpace', 'VITS 服务地址', '填写 VITS Gradio 兼容服务根地址，不要附加 /api/generate；可复制示例 Space 后查看自己的 API 地址：https://huggingface.co/spaces/ikechan8370/vits-uma-genshin-honkai'),
        field('huggingFaceReverseProxy', 'VITS Hugging Face 反代', '可选的 Hugging Face Space 请求和文件下载反代地址；没有自建反代时留空。'),
        field('autoJapanese', 'VITS 自动日语', '使用 VITS 时先把回复转换为日语再合成；会增加一次翻译请求。', 'Switch'),
        field('noiseScale', 'VITS 情感变化', 'VITS noise_scale 参数，数值越大情感变化通常越明显。', 'InputNumber', { min: 0, max: 1, step: 0.01 }),
        field('noiseScaleW', 'VITS 音素长度变化', 'VITS noise_scale_w 参数，用于控制音素时长变化。', 'InputNumber', { min: 0, max: 1, step: 0.01 }),
        field('lengthScale', 'VITS 语速', 'VITS length_scale 参数；通常越大语速越慢。', 'InputNumber', { min: 0.1, max: 2, step: 0.1 }),
        field('voicevoxSpace', 'VoiceVox 服务地址', '填写可访问的 VOICEVOX Engine HTTP 根地址，例如 http://127.0.0.1:50021；自建参考：https://github.com/VOICEVOX/voicevox_engine'),
        field('voicevoxTTSSpeaker', 'VoiceVox 默认角色', 'VoiceVox 语音回复默认使用的角色和风格。', 'Select', { options: voicevoxRoleOptions }),
        field('azureTTSKey', 'Azure TTS Key', '在 Azure 门户创建 Speech 服务后填写 Key，并同步配置下方区域：https://portal.azure.com/；该密钥只用于语音合成，不属于模型 Provider。', 'InputPassword'),
        field('azureTTSRegion', 'Azure TTS 区域', 'Microsoft Speech 资源所在区域，例如 eastasia。'),
        field('azureTTSSpeaker', 'Azure TTS 默认角色', 'Azure TTS 默认使用的语音角色。', 'Select', { options: azureRoleOptions }),
        field('azureTTSEmotion', 'Azure TTS 情绪', '根据模型输出的情绪标记选择 Azure TTS 说话风格。', 'Switch'),
        field('enhanceAzureTTSEmotion', '增强 Azure TTS 情绪提示', '在系统提示中要求模型输出 Azure TTS 情绪标记；会改变模型回复格式。', 'Switch'),
        divider('表情与音乐'),
        field('emojiBaseURL', 'Emoji Kitchen 服务地址', '两个 Emoji 合成图片时使用的兼容服务根地址。'),
        field('sunoSessToken', 'Suno Session Token', '音乐合成功能使用的 Session Token；多个账号按相同顺序用逗号分隔。', 'InputPassword'),
        field('sunoClientToken', 'Suno Client Token', '与 Session Token 一一对应的 Client Token；只保存到本机真实配置。', 'InputPassword'),
        field('enableChatSuno', '对话生成 Suno 结构', '要求普通聊天在创作歌曲时输出 Suno 可消费的结构化歌词；只影响提示词。', 'Switch')
    ];
}
