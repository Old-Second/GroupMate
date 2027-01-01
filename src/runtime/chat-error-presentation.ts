export type ChatErrorPresentationCode =
  | 'conversation_not_found'
  | 'provider_config_missing'
  | 'provider_invalid_format'
  | 'provider_auth_failed'
  | 'provider_balance_insufficient'
  | 'provider_invalid_parameters'
  | 'provider_rate_limited'
  | 'provider_server_error'
  | 'provider_overloaded'
  | 'provider_timeout'
  | 'provider_connection_failed'
  | 'provider_protocol_error'
  | 'provider_content_filtered'
  | 'invalid_request'
  | 'invalid_session'
  | 'storage_unavailable'
  | 'storage_invalid_data'
  | 'context_budget_exceeded'
  | 'run_budget_exceeded'
  | 'checkpoint_conflict'
  | 'checkpoint_invalid'
  | 'approval_expired'
  | 'authorization_changed'
  | 'tool_outcome_unknown'
  | 'legacy_entry_kind_unavailable'
  | 'cancelled'
  | 'internal_error'
  | 'provider_unknown_error'

export interface ChatErrorPresentation {
  code: ChatErrorPresentationCode
  message: string
  statusCode: number | null
  resetConversation: boolean
}

export interface ChatErrorMetadata {
  name: string
  code: string
  statusCode: number | null
}

const LEGACY_CONVERSATION_NOT_FOUND = 'Error: {"detail":"Conversation not found"}'
const MISSING_API_KEY = 'OpenAI missing required apiKey'
const SAFE_TOKEN = /^[a-z0-9_.-]{1,64}$/i

const TIMEOUT_NAMES = new Set([
  'AbortError',
  'PTimeoutError',
  'TimeoutError'
])

const TIMEOUT_CODES = new Set([
  'ABORT_ERR',
  'ERR_TIMEOUT',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT'
])

const CONNECTION_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'UND_ERR_SOCKET'
])

const STATUS_PRESENTATIONS = new Map<number, Omit<ChatErrorPresentation, 'statusCode'>>([
  [400, {
    code: 'provider_invalid_format',
    message: '请求格式不正确，请联系机器人主人',
    resetConversation: false
  }],
  [401, {
    code: 'provider_auth_failed',
    message: 'AI 服务鉴权失败，请联系机器人主人',
    resetConversation: false
  }],
  [402, {
    code: 'provider_balance_insufficient',
    message: 'AI 服务余额不足，请联系机器人主人',
    resetConversation: false
  }],
  [422, {
    code: 'provider_invalid_parameters',
    message: '请求参数不受支持，请联系机器人主人',
    resetConversation: false
  }],
  [429, {
    code: 'provider_rate_limited',
    message: 'AI 服务请求过多，请稍后重试',
    resetConversation: false
  }],
  [500, {
    code: 'provider_server_error',
    message: 'AI 服务暂时异常，请稍后重试',
    resetConversation: false
  }],
  [503, {
    code: 'provider_overloaded',
    message: 'AI 服务繁忙，请稍后重试',
    resetConversation: false
  }]
])

const STABLE_ERROR_PRESENTATIONS = new Map<string, Omit<ChatErrorPresentation, 'statusCode'>>([
  ['provider_authentication', {
    code: 'provider_auth_failed',
    message: 'AI 服务鉴权失败，请联系机器人主人',
    resetConversation: false
  }],
  ['provider_invalid_request', {
    code: 'provider_invalid_format',
    message: '请求格式不正确，请联系机器人主人',
    resetConversation: false
  }],
  ['provider_rate_limited', {
    code: 'provider_rate_limited',
    message: 'AI 服务请求过多，请稍后重试',
    resetConversation: false
  }],
  ['provider_unavailable', {
    code: 'provider_overloaded',
    message: 'AI 服务繁忙，请稍后重试',
    resetConversation: false
  }],
  ['provider_timeout', {
    code: 'provider_timeout',
    message: 'AI 服务响应超时，请稍后重试',
    resetConversation: false
  }],
  ['provider_protocol_error', {
    code: 'provider_protocol_error',
    message: 'AI 服务响应格式异常，请稍后重试',
    resetConversation: false
  }],
  ['context_budget_exceeded', {
    code: 'context_budget_exceeded',
    message: '当前请求超出可用上下文范围，请缩短内容后重试',
    resetConversation: false
  }],
  ['run_budget_exceeded', {
    code: 'run_budget_exceeded',
    message: '任务执行已达到资源上限，请稍后重试',
    resetConversation: false
  }],
  ['checkpoint_conflict', {
    code: 'checkpoint_conflict',
    message: '任务状态已更新，请重试',
    resetConversation: false
  }],
  ['checkpoint_invalid', {
    code: 'checkpoint_invalid',
    message: '任务状态无法恢复，请重新发起',
    resetConversation: false
  }],
  ['approval_expired', {
    code: 'approval_expired',
    message: '本次操作审批已过期，请重新发起',
    resetConversation: false
  }],
  ['authorization_changed', {
    code: 'authorization_changed',
    message: '当前权限或目标状态已变化，操作未执行',
    resetConversation: false
  }],
  ['tool_outcome_unknown', {
    code: 'tool_outcome_unknown',
    message: '操作结果暂时无法确认，请勿重复提交',
    resetConversation: false
  }],
  ['legacy_entry_kind_unavailable', {
    code: 'legacy_entry_kind_unavailable',
    message: '旧任务缺少可信入口信息，无法安全恢复回复。',
    resetConversation: false
  }],
  ['cancelled', {
    code: 'cancelled',
    message: '任务已取消',
    resetConversation: false
  }],
  ['internal_error', {
    code: 'internal_error',
    message: '处理请求时出现异常，请稍后重试',
    resetConversation: false
  }]
])

function readDataProperty (value: unknown, property: PropertyKey): unknown {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
    return undefined
  }

  let current: object | null = value as object
  for (let depth = 0; current && depth < 4; depth += 1) {
    let descriptor: PropertyDescriptor | undefined
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, property)
    } catch {
      return undefined
    }
    if (descriptor) {
      return Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined
    }
    try {
      current = Object.getPrototypeOf(current)
    } catch {
      return undefined
    }
  }
  return undefined
}

function readStringProperty (value: unknown, property: PropertyKey): string | undefined {
  const candidate = readDataProperty(value, property)
  return typeof candidate === 'string' ? candidate : undefined
}

function readDetailProperty (value: unknown, property: PropertyKey): unknown {
  const details = readDataProperty(value, 'details')
  return readDataProperty(details, property)
}

function readDetailStringProperty (value: unknown, property: PropertyKey): string | undefined {
  const candidate = readDetailProperty(value, property)
  return typeof candidate === 'string' ? candidate : undefined
}

function validStatusCode (candidate: unknown): number | null {
  return typeof candidate === 'number' &&
    Number.isInteger(candidate) &&
    candidate >= 100 &&
    candidate <= 599
    ? candidate
    : null
}

function getStatusCode (error: unknown): number | null {
  const topStatusCode = validStatusCode(readDataProperty(error, 'statusCode'))
  if (topStatusCode !== null) return topStatusCode
  const topStatus = validStatusCode(readDataProperty(error, 'status'))
  if (topStatus !== null) return topStatus
  const detailStatusCode = validStatusCode(readDetailProperty(error, 'statusCode'))
  if (detailStatusCode !== null) return detailStatusCode
  return validStatusCode(readDetailProperty(error, 'status'))
}

function getSafeToken (value: string | undefined): string {
  return value && SAFE_TOKEN.test(value) ? value : 'unknown'
}

function createPresentation (
  code: ChatErrorPresentationCode,
  message: string,
  statusCode: number | null = null,
  resetConversation = false
): ChatErrorPresentation {
  return { code, message, statusCode, resetConversation }
}

export function readChatErrorMetadata (error: unknown): ChatErrorMetadata {
  return {
    name: getSafeToken(readStringProperty(error, 'name')),
    code: getSafeToken(readStringProperty(error, 'code')),
    statusCode: getStatusCode(error)
  }
}

const INTERNAL_STAGE_MESSAGES = new Map<string, string>([
  ['agent.service.binding', '上下文组装校验异常，请稍后重试（上下文处理）'],
  ['context.project_spans', '上下文组装校验异常，请稍后重试（上下文处理）'],
  ['context.plan', '上下文组装校验异常，请稍后重试（上下文处理）'],
  ['agent.service.create_runtime', '运行环境初始化异常，请稍后重试（运行初始化）'],
  ['agent.bridge.runtime', '运行环境初始化异常，请稍后重试（运行初始化）'],
  ['agent.service.lifecycle', '回复通道初始化异常，请稍后重试（回复通道）'],
  ['agent.service.engine_start', '任务执行引擎异常，请稍后重试（执行引擎）'],
  ['run.engine', '任务执行引擎异常，请稍后重试（执行引擎）'],
  ['agent.bridge', '请求预处理异常，请稍后重试（请求预处理）']
])

function readSafeTokenProperty (value: unknown, property: PropertyKey): string | undefined {
  const candidate = readStringProperty(value, property)
  return candidate !== undefined && SAFE_TOKEN.test(candidate) && candidate !== 'unknown'
    ? candidate
    : undefined
}

function readSafeDetailTokenProperty (value: unknown, property: PropertyKey): string | undefined {
  const candidate = readDetailStringProperty(value, property)
  return candidate !== undefined && SAFE_TOKEN.test(candidate) && candidate !== 'unknown'
    ? candidate
    : undefined
}

export function getChatErrorPresentation (error: unknown): ChatErrorPresentation {
  if (error === LEGACY_CONVERSATION_NOT_FOUND) {
    return createPresentation(
      'conversation_not_found',
      '当前对话异常，已经清除，请重试',
      null,
      true
    )
  }

  const code = readStringProperty(error, 'code')
  const stage = readSafeTokenProperty(error, 'stage')
  const reason = readDetailStringProperty(error, 'reason')
  const causeName = readSafeDetailTokenProperty(error, 'causeName')
  if (code === 'provider_invalid_request') {
    const statusCode = getStatusCode(error)
    const profileCode = readDetailStringProperty(error, 'profileCode') ?? readStringProperty(error, 'profileCode')
    const providerCode = readDetailStringProperty(error, 'providerCode') ?? readStringProperty(error, 'providerCode')
    if (providerCode === 'context_length_exceeded') {
      return createPresentation(
        'context_budget_exceeded',
        '当前请求超出可用上下文范围，请缩短内容后重试',
        statusCode
      )
    }
    if (statusCode === 402 || profileCode === 'deepseek_balance_insufficient' || providerCode === 'insufficient_balance_error') {
      return { ...STATUS_PRESENTATIONS.get(402)!, statusCode: statusCode ?? 402 }
    }
    if (statusCode === 422 || profileCode === 'deepseek_invalid_parameters') {
      return { ...STATUS_PRESENTATIONS.get(422)!, statusCode: statusCode ?? 422 }
    }
  }
  if (code === 'provider_unavailable') {
    const statusCode = getStatusCode(error)
    const profileCode = readDetailStringProperty(error, 'profileCode') ?? readStringProperty(error, 'profileCode')
    const providerCode = readDetailStringProperty(error, 'providerCode') ?? readStringProperty(error, 'providerCode')
    if (statusCode === 500 || profileCode === 'deepseek_server_error' || providerCode === 'server_error') {
      return { ...STATUS_PRESENTATIONS.get(500)!, statusCode: statusCode ?? 500 }
    }
  }
  if (code === 'provider_protocol_error') {
    const profileCode = readDetailStringProperty(error, 'profileCode') ?? readStringProperty(error, 'profileCode')
    if (reason === 'provider_content_filtered' || reason === 'provider_refusal' || profileCode === 'deepseek_content_filtered') {
      return createPresentation(
        'provider_content_filtered',
        '内容触发服务商安全审核，请调整表述后重试',
        getStatusCode(error)
      )
    }
  }
  if (code === 'invalid_request') {
    const message = stage === 'context.project_spans' || reason === 'context_canonical_invalid'
      ? '上下文内容编码异常，请稍后重试（上下文校验）'
      : stage === 'context.protocol' || stage === 'context.plan'
        ? '上下文工具状态异常，请重试或使用 #清空对话'
        : stage === 'agent.bridge.input'
          ? '请求内容为空，请补充内容后重试'
          : '请求内容或格式无效，请调整后重试'
    return createPresentation('invalid_request', message, getStatusCode(error))
  }
  if (code === 'invalid_session') {
    return createPresentation(
      'invalid_session',
      '会话历史格式异常，请使用 #清空对话 后重试',
      getStatusCode(error)
    )
  }
  if (code === 'storage_unavailable') {
    return createPresentation(
      'storage_unavailable',
      '本地任务存储暂时不可用，请稍后重试',
      getStatusCode(error)
    )
  }
  if (code === 'storage_invalid_data') {
    return createPresentation(
      'storage_invalid_data',
      '本地任务状态数据异常，请联系机器人主人',
      getStatusCode(error)
    )
  }
  if (code === 'authorization_changed') {
    return createPresentation(
      'authorization_changed',
      stage === 'run.context_authority'
        ? '群成员状态或上下文校验未通过，请稍后重试'
        : '当前权限或目标状态已变化，操作未执行',
      getStatusCode(error)
    )
  }
  if (code === 'internal_error' || code === 'internal') {
    const stageMessage = stage === undefined ? undefined : INTERNAL_STAGE_MESSAGES.get(stage)
    const message = stageMessage !== undefined
      ? stageMessage
      : causeName !== undefined && stage !== undefined
        ? `内部处理异常，请稍后重试（${stage} · ${causeName}）`
        : stage !== undefined
          ? `内部处理异常，请稍后重试（${stage}）`
          : causeName !== undefined
            ? `内部处理异常，请稍后重试（${causeName}）`
            : '处理请求时出现异常，请稍后重试'
    return createPresentation('internal_error', message, getStatusCode(error))
  }
  const stablePresentation = code === undefined
    ? undefined
    : STABLE_ERROR_PRESENTATIONS.get(code)
  if (stablePresentation) {
    return {
      ...stablePresentation,
      statusCode: code === 'legacy_entry_kind_unavailable' ? null : getStatusCode(error)
    }
  }

  const statusCode = getStatusCode(error)
  const statusPresentation = statusCode === null
    ? undefined
    : STATUS_PRESENTATIONS.get(statusCode)
  if (statusPresentation) {
    return { ...statusPresentation, statusCode }
  }

  const message = readStringProperty(error, 'message')
  if (message === MISSING_API_KEY) {
    return createPresentation(
      'provider_config_missing',
      'AI 服务尚未配置，请联系机器人主人',
      statusCode
    )
  }

  const name = readStringProperty(error, 'name')
  if ((name && TIMEOUT_NAMES.has(name)) || (code && TIMEOUT_CODES.has(code))) {
    return createPresentation(
      'provider_timeout',
      'AI 服务响应超时，请稍后重试',
      statusCode
    )
  }
  if (code && CONNECTION_CODES.has(code)) {
    return createPresentation(
      'provider_connection_failed',
      '无法连接 AI 服务，请稍后重试',
      statusCode
    )
  }

  if (statusCode === 502) {
    return createPresentation(
      'provider_unknown_error',
      'AI 服务网关异常（HTTP 502），请稍后重试',
      statusCode
    )
  }
  if (statusCode === 504) {
    return createPresentation(
      'provider_unknown_error',
      'AI 服务网关超时（HTTP 504），请稍后重试',
      statusCode
    )
  }
  if (statusCode !== null) {
    return createPresentation(
      'provider_unknown_error',
      `AI 服务返回异常（HTTP ${statusCode}），请稍后重试`,
      statusCode
    )
  }

  return createPresentation(
    'provider_unknown_error',
    '处理请求时出现异常，请稍后重试',
    statusCode
  )
}
