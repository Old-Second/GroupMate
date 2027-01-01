import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  getChatErrorPresentation,
  readChatErrorMetadata
} from '../../src/runtime/chat-error-presentation.js'
import { AgentError, type AgentErrorCode } from '../../src/agent/contracts/error.js'

const deepSeekStatusCases = [
  [400, 'provider_invalid_format', '请求格式不正确，请联系机器人主人'],
  [401, 'provider_auth_failed', 'AI 服务鉴权失败，请联系机器人主人'],
  [402, 'provider_balance_insufficient', 'AI 服务余额不足，请联系机器人主人'],
  [422, 'provider_invalid_parameters', '请求参数不受支持，请联系机器人主人'],
  [429, 'provider_rate_limited', 'AI 服务请求过多，请稍后重试'],
  [500, 'provider_server_error', 'AI 服务暂时异常，请稍后重试'],
  [503, 'provider_overloaded', 'AI 服务繁忙，请稍后重试']
] as const

for (const [statusCode, code, message] of deepSeekStatusCases) {
  test(`maps DeepSeek HTTP ${statusCode} to a fixed user message`, () => {
    assert.deepEqual(getChatErrorPresentation({ statusCode }), {
      code,
      message,
      statusCode,
      resetConversation: false
    })
  })
}

test('classifies local configuration, timeout and connection failures', () => {
  assert.equal(
    getChatErrorPresentation(new Error('OpenAI missing required apiKey')).code,
    'provider_config_missing'
  )
  assert.equal(
    getChatErrorPresentation({ name: 'TimeoutError' }).code,
    'provider_timeout'
  )
  assert.equal(
    getChatErrorPresentation({ code: 'ETIMEDOUT' }).code,
    'provider_timeout'
  )
  assert.equal(
    getChatErrorPresentation({ code: 'ECONNREFUSED' }).code,
    'provider_connection_failed'
  )
})

test('keeps the legacy conversation reset behavior without exposing its error', () => {
  assert.deepEqual(
    getChatErrorPresentation('Error: {"detail":"Conversation not found"}'),
    {
      code: 'conversation_not_found',
      message: '当前对话异常，已经清除，请重试',
      statusCode: null,
      resetConversation: true
    }
  )
})

test('uses specific gateway error messages for unlisted HTTP provider failures', () => {
  assert.deepEqual(getChatErrorPresentation({
    status: 502,
    message: 'secret prompt https://private.example sk-fixture'
  }), {
    code: 'provider_unknown_error',
    message: 'AI 服务网关异常（HTTP 502），请稍后重试',
    statusCode: 502,
    resetConversation: false
  })
  assert.deepEqual(getChatErrorPresentation({
    status: 504,
    message: 'secret prompt'
  }), {
    code: 'provider_unknown_error',
    message: 'AI 服务网关超时（HTTP 504），请稍后重试',
    statusCode: 504,
    resetConversation: false
  })
  assert.deepEqual(getChatErrorPresentation({
    status: 418,
    message: 'secret prompt'
  }), {
    code: 'provider_unknown_error',
    message: 'AI 服务返回异常（HTTP 418），请稍后重试',
    statusCode: 418,
    resetConversation: false
  })
})

test('legacy entry kind unavailable keeps its fixed safe presentation', () => {
  assert.deepEqual(getChatErrorPresentation({
    code: 'legacy_entry_kind_unavailable',
    statusCode: 503,
    message: '<EMPTY> private legacy body'
  }), {
    code: 'legacy_entry_kind_unavailable',
    message: '旧任务缺少可信入口信息，无法安全恢复回复。',
    statusCode: null,
    resetConversation: false
  })
})

const stableRunErrorCases = [
  ['provider_authentication', 'provider_auth_failed', 'AI 服务鉴权失败，请联系机器人主人'],
  ['provider_invalid_request', 'provider_invalid_format', '请求格式不正确，请联系机器人主人'],
  ['provider_rate_limited', 'provider_rate_limited', 'AI 服务请求过多，请稍后重试'],
  ['provider_unavailable', 'provider_overloaded', 'AI 服务繁忙，请稍后重试'],
  ['provider_timeout', 'provider_timeout', 'AI 服务响应超时，请稍后重试'],
  ['provider_protocol_error', 'provider_protocol_error', 'AI 服务响应格式异常，请稍后重试'],
  ['context_budget_exceeded', 'context_budget_exceeded', '当前请求超出可用上下文范围，请缩短内容后重试'],
  ['run_budget_exceeded', 'run_budget_exceeded', '任务执行已达到资源上限，请稍后重试'],
  ['checkpoint_conflict', 'checkpoint_conflict', '任务状态已更新，请重试'],
  ['checkpoint_invalid', 'checkpoint_invalid', '任务状态无法恢复，请重新发起'],
  ['approval_expired', 'approval_expired', '本次操作审批已过期，请重新发起'],
  ['authorization_changed', 'authorization_changed', '当前权限或目标状态已变化，操作未执行'],
  ['tool_outcome_unknown', 'tool_outcome_unknown', '操作结果暂时无法确认，请勿重复提交'],
  ['cancelled', 'cancelled', '任务已取消'],
  ['internal_error', 'internal_error', '内部处理异常，请稍后重试（run.advance）']
] as const satisfies readonly (readonly [AgentErrorCode, string, string])[]

for (const [errorCode, presentationCode, message] of stableRunErrorCases) {
  test(`maps stable run error ${errorCode} through the fixed presentation whitelist`, () => {
    const presentation = getChatErrorPresentation(new AgentError({
      code: errorCode,
      stage: 'run.advance',
      retryable: false,
      userMessage: 'secret endpoint https://private.example sk-fixture',
      details: { operation: 'safe' },
      cause: new Error('private provider body')
    }))

    assert.deepEqual(presentation, {
      code: presentationCode,
      message,
      statusCode: null,
      resetConversation: false
    })
    assert.doesNotMatch(
      JSON.stringify(presentation),
      /private\.example|sk-fixture|provider body|secret endpoint/
    )
  })
}

test('refines provider_invalid_request using details status, providerCode, and profileCode', () => {
  const balanceError = new AgentError({
    code: 'provider_invalid_request',
    stage: 'model.response',
    retryable: false,
    userMessage: 'secret https://private.example sk-fixture',
    details: {
      status: 402,
      providerCode: 'insufficient_balance_error',
      profileCode: 'deepseek_balance_insufficient'
    },
    cause: new Error('private provider body')
  })
  assert.deepEqual(getChatErrorPresentation(balanceError), {
    code: 'provider_balance_insufficient',
    message: 'AI 服务余额不足，请联系机器人主人',
    statusCode: 402,
    resetConversation: false
  })

  const invalidParamsError = new AgentError({
    code: 'provider_invalid_request',
    stage: 'model.response',
    retryable: false,
    userMessage: 'secret',
    details: {
      status: 422,
      profileCode: 'deepseek_invalid_parameters'
    }
  })
  assert.deepEqual(getChatErrorPresentation(invalidParamsError), {
    code: 'provider_invalid_parameters',
    message: '请求参数不受支持，请联系机器人主人',
    statusCode: 422,
    resetConversation: false
  })

  const badFormatError = new AgentError({
    code: 'provider_invalid_request',
    stage: 'model.response',
    retryable: false,
    userMessage: 'secret',
    details: { status: 400 }
  })
  assert.deepEqual(getChatErrorPresentation(badFormatError), {
    code: 'provider_invalid_format',
    message: '请求格式不正确，请联系机器人主人',
    statusCode: 400,
    resetConversation: false
  })
})

test('refines provider_unavailable 500 and content_filter / refusal errors', () => {
  assert.deepEqual(getChatErrorPresentation(new AgentError({
    code: 'provider_unavailable',
    stage: 'model.response',
    retryable: true,
    userMessage: 'secret',
    details: { status: 500, providerCode: 'server_error', profileCode: 'deepseek_server_error' }
  })), {
    code: 'provider_server_error',
    message: 'AI 服务暂时异常，请稍后重试',
    statusCode: 500,
    resetConversation: false
  })

  for (const details of [
    { reason: 'provider_content_filtered', profileCode: 'deepseek_content_filtered' },
    { reason: 'provider_refusal' }
  ] as readonly Readonly<Record<string, string>>[]) {
    assert.deepEqual(getChatErrorPresentation(new AgentError({
      code: 'provider_protocol_error',
      stage: 'model.response',
      retryable: false,
      userMessage: 'secret',
      details
    })), {
      code: 'provider_content_filtered',
      message: '内容触发服务商安全审核，请调整表述后重试',
      statusCode: null,
      resetConversation: false
    })
  }
})

test('refines invalid_request, invalid_session, storage errors, authorization_changed, context_length_exceeded, and internal_error stages', () => {
  assert.deepEqual(getChatErrorPresentation(new AgentError({
    code: 'provider_invalid_request',
    stage: 'model.response',
    retryable: false,
    userMessage: 'secret',
    details: { status: 400, providerCode: 'context_length_exceeded' }
  })), {
    code: 'context_budget_exceeded',
    message: '当前请求超出可用上下文范围，请缩短内容后重试',
    statusCode: 400,
    resetConversation: false
  })

  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'invalid_request',
    stage: 'context.project_spans',
    retryable: false,
    userMessage: 'secret',
    details: { reason: 'context_canonical_invalid' }
  })).message, '上下文内容编码异常，请稍后重试（上下文校验）')
  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'invalid_request',
    stage: 'context.protocol',
    retryable: false,
    userMessage: 'secret'
  })).message, '上下文工具状态异常，请重试或使用 #清空对话')
  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'invalid_request',
    stage: 'agent.bridge.input',
    retryable: false,
    userMessage: 'secret'
  })).message, '请求内容为空，请补充内容后重试')
  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'invalid_request',
    stage: 'other',
    retryable: false,
    userMessage: 'secret'
  })).message, '请求内容或格式无效，请调整后重试')

  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'invalid_session',
    stage: 'context.session',
    retryable: false,
    userMessage: 'secret'
  })).message, '会话历史格式异常，请使用 #清空对话 后重试')
  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'storage_unavailable',
    stage: 'run.store',
    retryable: true,
    userMessage: 'secret'
  })).message, '本地任务存储暂时不可用，请稍后重试')
  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'storage_invalid_data',
    stage: 'run.store',
    retryable: false,
    userMessage: 'secret'
  })).message, '本地任务状态数据异常，请联系机器人主人')

  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'authorization_changed',
    stage: 'run.context_authority',
    retryable: false,
    userMessage: 'secret'
  })).message, '群成员状态或上下文校验未通过，请稍后重试')
  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'authorization_changed',
    stage: 'run.advance',
    retryable: false,
    userMessage: 'secret'
  })).message, '当前权限或目标状态已变化，操作未执行')

  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'internal_error',
    stage: 'agent.service.binding',
    retryable: false,
    userMessage: 'secret',
    details: { causeName: 'TypeError' }
  })).message, '上下文组装校验异常，请稍后重试（上下文处理）')
  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'internal_error',
    stage: 'agent.service.create_runtime',
    retryable: false,
    userMessage: 'secret'
  })).message, '运行环境初始化异常，请稍后重试（运行初始化）')
  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'internal_error',
    stage: 'agent.service.lifecycle',
    retryable: false,
    userMessage: 'secret'
  })).message, '回复通道初始化异常，请稍后重试（回复通道）')
  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'internal_error',
    stage: 'agent.service.engine_start',
    retryable: false,
    userMessage: 'secret'
  })).message, '任务执行引擎异常，请稍后重试（执行引擎）')
  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'internal_error',
    stage: 'agent.bridge',
    retryable: false,
    userMessage: 'secret'
  })).message, '请求预处理异常，请稍后重试（请求预处理）')
  assert.equal(getChatErrorPresentation(new AgentError({
    code: 'internal_error',
    stage: 'custom.stage',
    retryable: false,
    userMessage: 'secret',
    details: { causeName: 'TypeError' }
  })).message, '内部处理异常，请稍后重试（custom.stage · TypeError）')
  assert.equal(getChatErrorPresentation({
    code: 'internal_error',
    details: { causeName: 'RangeError' }
  }).message, '内部处理异常，请稍后重试（RangeError）')
  assert.equal(getChatErrorPresentation({
    code: 'internal_error'
  }).message, '处理请求时出现异常，请稍后重试')
})

test('does not invoke hostile error accessors or serialization hooks', () => {
  let accessorCalls = 0
  let serializationCalls = 0
  const hostile = Object.create(null)
  for (const key of ['statusCode', 'status', 'name', 'code', 'message', 'details']) {
    Object.defineProperty(hostile, key, {
      get () {
        accessorCalls += 1
        throw new Error(`hostile ${key}`)
      }
    })
  }
  Object.defineProperty(hostile, 'toString', {
    value () {
      serializationCalls += 1
      return 'sk-fixture https://private.example secret prompt'
    }
  })
  Object.defineProperty(hostile, 'toJSON', {
    value () {
      serializationCalls += 1
      return 'sk-fixture https://private.example secret prompt'
    }
  })

  const presentation = getChatErrorPresentation(hostile)
  const metadata = readChatErrorMetadata(hostile)

  assert.deepEqual(presentation, {
    code: 'provider_unknown_error',
    message: '处理请求时出现异常，请稍后重试',
    statusCode: null,
    resetConversation: false
  })
  assert.deepEqual(metadata, {
    name: 'unknown',
    code: 'unknown',
    statusCode: null
  })
  assert.equal(accessorCalls, 0)
  assert.equal(serializationCalls, 0)
  assert.doesNotMatch(
    JSON.stringify({ presentation, metadata }),
    /sk-fixture|private\.example|secret prompt/
  )
})
