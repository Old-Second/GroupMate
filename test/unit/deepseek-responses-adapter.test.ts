import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DeepSeekResponsesAdapter,
  buildImmutableDeepSeekResponsesRequest,
  decodeResponsesPayload,
  normalizeResponsesEndpoint
} from '../../src/agent/model/deepseek-responses-adapter.js'
import { ModelProviderError, type ModelRequest } from '../../src/agent/model/model-adapter.js'
import type { OpenAIResponseLike } from '../../src/agent/model/openai-wire.js'
import { createOpenAICompatibleCompletionFacade } from '../../src/runtime/completion-facade.js'
import { createHostModelPort } from '../../src/runtime/host/host-model-port.js'

const CACHE_ID = `gm_g_${'a'.repeat(43)}`

function jsonResponse (payload: unknown, status = 200): OpenAIResponseLike {
  const body = JSON.stringify(payload)
  return Object.freeze({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    text: async () => body
  })
}

function sseResponse (events: readonly string[]): OpenAIResponseLike {
  return Object.freeze({
    ok: true,
    status: 200,
    statusText: 'OK',
    body: {
      async * [Symbol.asyncIterator] () {
        for (const chunk of events) {
          yield Buffer.from(chunk, 'utf8')
        }
      }
    }
  })
}

function baseRequest (overrides: Partial<ModelRequest> = {}): ModelRequest {
  return Object.freeze({
    model: 'deepseek-flash',
    messages: Object.freeze([
      Object.freeze({ role: 'system' as const, content: 'You are concise.' }),
      Object.freeze({ role: 'user' as const, content: 'Hello' })
    ]),
    tools: Object.freeze([]),
    toolMode: 'disabled' as const,
    streaming: false,
    maxOutputTokens: 256,
    reasoning: Object.freeze({ enabled: false }),
    ...overrides
  })
}

test('normalizeResponsesEndpoint handles root, /v1, /chat/completions, /responses and rejects bad URLs', () => {
  assert.equal(normalizeResponsesEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/responses')
  assert.equal(normalizeResponsesEndpoint('https://api.deepseek.com/'), 'https://api.deepseek.com/responses')
  assert.equal(normalizeResponsesEndpoint('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/responses')
  assert.equal(normalizeResponsesEndpoint('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/responses')
  assert.equal(
    normalizeResponsesEndpoint('https://api.deepseek.com/v1/chat/completions'),
    'https://api.deepseek.com/v1/responses'
  )
  assert.equal(
    normalizeResponsesEndpoint('https://api.deepseek.com/v1/responses?foo=1#bar'),
    'https://api.deepseek.com/v1/responses'
  )
  assert.throws(() => normalizeResponsesEndpoint('ftp://api.deepseek.com/v1'), /invalid_provider_endpoint|请求/)
  assert.throws(() => normalizeResponsesEndpoint('not-a-url'), /invalid_provider_endpoint|请求/)
})

test('buildImmutableDeepSeekResponsesRequest encodes stateless input, effort, images, tools and omits unsupported fields', () => {
  const payload = buildImmutableDeepSeekResponsesRequest(baseRequest({
    reasoning: { enabled: true, effort: 'high' },
    temperature: 0.4,
    topP: 0.5,
    metadata: { cacheIsolationId: CACHE_ID },
    tools: [{
      name: 'lookup_weather',
      description: 'Look up weather.',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
    }],
    toolMode: 'auto',
    messages: [
      { role: 'developer', content: 'System rule.' },
      {
        role: 'user',
        content: 'Describe this.',
        imageUrls: ['https://example.invalid/pic.png'],
        imageDataUrls: ['data:image/png;base64,iVBORw0KGgo=']
      },
      {
        role: 'assistant',
        content: 'Checking weather.',
        toolCalls: [{
          callId: 'call_1',
          name: 'lookup_weather',
          arguments: { city: 'Beijing' },
          argumentsText: '{"city":"Beijing"}'
        }],
        providerState: {
          profileId: 'deepseek',
          profileVersion: 1,
          payload: { reasoningContent: 'Need to call weather tool.' }
        }
      },
      {
        role: 'tool',
        toolCallId: 'call_1',
        content: '{"temp":20}'
      }
    ]
  }))

  assert.equal(payload.model, 'deepseek-flash')
  assert.equal(payload.max_output_tokens, 256)
  assert.deepEqual(payload.reasoning, { effort: 'high' })
  assert.equal(Object.hasOwn(payload, 'temperature'), false)
  assert.equal(payload.top_p, 0.95)
  assert.equal(payload.user_id, CACHE_ID)
  assert.equal(Object.hasOwn(payload, 'store'), false)
  assert.equal(Object.hasOwn(payload, 'previous_response_id'), false)
  assert.equal(Object.hasOwn(payload, 'prompt_cache_key'), false)
  assert.equal(Object.hasOwn(payload, 'safety_identifier'), false)
  assert.deepEqual(payload.tools, [{
    type: 'function',
    name: 'lookup_weather',
    description: 'Look up weather.',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
  }])
  assert.equal(payload.tool_choice, 'auto')
  const disabledWithTools = buildImmutableDeepSeekResponsesRequest(baseRequest({
    tools: Object.freeze([{
      name: 'lookup_weather',
      description: 'Look up weather.',
      parameters: Object.freeze({ type: 'object', properties: Object.freeze({ city: Object.freeze({ type: 'string' }) }), required: Object.freeze(['city']) })
    }]),
    toolMode: 'disabled'
  }))
  assert.equal(disabledWithTools.tool_choice, 'none')
  assert.equal(Array.isArray(disabledWithTools.tools) && disabledWithTools.tools.length === 1, true)
  const disabledEmpty = buildImmutableDeepSeekResponsesRequest(baseRequest({ toolMode: 'disabled', tools: Object.freeze([]) }))
  assert.equal(Object.hasOwn(disabledEmpty, 'tools'), false)
  assert.equal(Object.hasOwn(disabledEmpty, 'tool_choice'), false)
  assert.deepEqual(payload.input, [
    { type: 'message', role: 'system', content: 'System rule.' },
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'Describe this.' },
        { type: 'input_image', image_url: 'https://example.invalid/pic.png', detail: 'low' },
        { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'low' }
      ]
    },
    {
      type: 'reasoning',
      content: [{ type: 'reasoning_text', text: 'Need to call weather tool.' }]
    },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Checking weather.' }]
    },
    {
      type: 'function_call',
      call_id: 'call_1',
      name: 'lookup_weather',
      arguments: '{"city":"Beijing"}'
    },
    {
      type: 'function_call_output',
      call_id: 'call_1',
      output: '{"temp":20}'
    }
  ])

  const disabled = buildImmutableDeepSeekResponsesRequest(baseRequest({
    reasoning: { enabled: false },
    temperature: 0.7
  }))
  assert.deepEqual(disabled.reasoning, { effort: 'none' })
  assert.equal(disabled.temperature, 0.7)

  const collapsed = buildImmutableDeepSeekResponsesRequest(baseRequest({
    reasoning: { enabled: true, effort: 'ultra' }
  }))
  assert.deepEqual(collapsed.reasoning, { effort: 'max' })

  assert.throws(() => buildImmutableDeepSeekResponsesRequest(baseRequest({
    reasoning: { enabled: true, effort: 'high' },
    toolMode: 'required',
    tools: [{ name: 't1', description: 'desc', parameters: { type: 'object' } }]
  })), error => error instanceof ModelProviderError && error.details?.reason === 'deepseek_required_tools_with_thinking')

  assert.throws(() => buildImmutableDeepSeekResponsesRequest(baseRequest({
    model: 'deepseek-v4-pro',
    messages: [{ role: 'user', content: 'see', imageUrls: ['https://example.invalid/a.png'] }]
  })), error => error instanceof ModelProviderError && error.details?.reason === 'deepseek_model_does_not_support_images')

  assert.throws(() => buildImmutableDeepSeekResponsesRequest(baseRequest({
    reasoning: { enabled: true, effort: 'low' },
    toolMode: 'auto',
    tools: [{ name: 't1', description: 'desc', parameters: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [{ callId: 'c1', name: 't1', arguments: {} }]
      },
      { role: 'tool', toolCallId: 'c1', content: '{}' }
    ]
  })), error => error instanceof ModelProviderError && error.details?.reason === 'missing_provider_state')
})

test('decodeResponsesPayload handles error:null, reasoning variants, function calls, cache usage and incomplete/failed states', () => {
  const turn = decodeResponsesPayload({
    id: 'resp_01',
    status: 'completed',
    error: null,
    incomplete_details: null,
    output: [
      {
        type: 'reasoning',
        content: [{ type: 'reasoning_text', text: 'Plan carefully.' }]
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Done.' }]
      },
      {
        type: 'function_call',
        call_id: 'call_42',
        name: 'get_time',
        arguments: '{"tz":"Asia/Shanghai"}'
      }
    ],
    usage: {
      input_tokens: 100,
      output_tokens: 30,
      total_tokens: 130,
      input_tokens_details: { cached_tokens: 40 }
    }
  })

  assert.equal(turn.responseId, 'resp_01')
  assert.equal(turn.text, 'Done.')
  assert.equal(turn.finishReason, 'tool_calls')
  assert.deepEqual(turn.reasoning, { text: 'Plan carefully.', truncated: false })
  assert.deepEqual(turn.usage, {
    inputTokens: 100,
    outputTokens: 30,
    totalTokens: 130,
    inputCache: { hitTokens: 40, missTokens: 60 }
  })
  assert.deepEqual(turn.providerState, {
    profileId: 'deepseek',
    profileVersion: 1,
    payload: { reasoningContent: 'Plan carefully.' }
  })
  assert.deepEqual(turn.toolCalls, [{
    index: 0,
    callId: 'call_42',
    name: 'get_time',
    argumentsText: '{"tz":"Asia/Shanghai"}',
    arguments: { tz: 'Asia/Shanghai' }
  }])

  const textReasoningTurn = decodeResponsesPayload({
    id: 'resp_02',
    status: 'completed',
    error: null,
    output: [{ type: 'reasoning', text: 'Legacy reasoning field.' }],
    output_text: 'Fallback output text.'
  })
  assert.equal(textReasoningTurn.text, 'Fallback output text.')
  assert.equal(textReasoningTurn.reasoning?.text, 'Legacy reasoning field.')
  assert.equal(textReasoningTurn.finishReason, 'stop')

  const truncated = decodeResponsesPayload({
    id: 'resp_03',
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Partial' }] }]
  })
  assert.equal(truncated.finishReason, 'length')

  const filtered = decodeResponsesPayload({
    id: 'resp_04',
    status: 'incomplete',
    incomplete_details: { reason: 'content_filter' },
    output: []
  })
  assert.equal(filtered.finishReason, 'content_filter')

  assert.throws(
    () => decodeResponsesPayload({ id: 'resp_05', status: 'failed', error: { code: 'server_error' } }),
    error => error instanceof ModelProviderError &&
      error.code === 'provider_unavailable' &&
      error.profileCode === 'deepseek_server_error' &&
      error.retryable
  )
  assert.throws(
    () => decodeResponsesPayload({ id: 'resp_06', status: 'failed', error: { code: 'insufficient_balance_error' } }),
    error => error instanceof ModelProviderError &&
      error.code === 'provider_invalid_request' &&
      error.profileCode === 'deepseek_balance_insufficient' &&
      !error.retryable
  )
  assert.throws(
    () => decodeResponsesPayload({ id: 'resp_07', status: 'failed', error: { code: 'invalid_parameters' } }),
    error => error instanceof ModelProviderError &&
      error.code === 'provider_invalid_request' &&
      error.profileCode === 'deepseek_invalid_parameters' &&
      !error.retryable
  )
  assert.throws(
    () => decodeResponsesPayload({ id: 'resp_08', status: 'failed', error: { code: 'context_length_exceeded' } }),
    error => error instanceof ModelProviderError &&
      error.code === 'context_budget_exceeded' &&
      error.profileCode === 'deepseek_context_length_exceeded' &&
      !error.retryable
  )
  assert.throws(
    () => decodeResponsesPayload({ id: 'resp_09', status: 'failed', error: { code: 'content_filter' } }),
    error => error instanceof ModelProviderError &&
      error.code === 'provider_protocol_error' &&
      error.profileCode === 'deepseek_content_filtered' &&
      error.details.reason === 'provider_content_filtered' &&
      !error.retryable
  )
  assert.throws(
    () => decodeResponsesPayload({ id: 'resp_10', status: 'failed', error: { code: 'authentication_error' } }),
    error => error instanceof ModelProviderError &&
      error.code === 'provider_authentication' &&
      !error.retryable
  )
})

test('DeepSeekResponsesAdapter parses streaming SSE without [DONE] and rejects incomplete/failed streams', async () => {
  const adapter = new DeepSeekResponsesAdapter({
    endpoint: 'https://api.deepseek.com/v1',
    apiKey: 'fixture-key',
    fetch: async () => sseResponse([
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_sse_1"}}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning"}}\n\n',
      'event: response.reasoning_text.delta\ndata: {"type":"response.reasoning_text.delta","output_index":0,"delta":"Step 1. "}\n\n',
      'event: response.reasoning_text.done\ndata: {"type":"response.reasoning_text.done","output_index":0,"text":"Step 1. Done."}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"type":"message"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":1,"delta":"Hi "}\n\n',
      'event: response.output_text.done\ndata: {"type":"response.output_text.done","output_index":1,"text":"Hi there."}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":2,"item":{"type":"function_call","call_id":"call_s","name":"ping"}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":2,"delta":"{\\"x\\":"}\n\n',
      'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","output_index":2,"arguments":"{\\"x\\":1}"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_sse_1","status":"completed","error":null,"output":[],"usage":{"input_tokens":50,"output_tokens":20,"total_tokens":70,"input_tokens_details":{"cached_tokens":10}}}}\n\n'
    ])
  })

  const turn = await adapter.complete(baseRequest({ streaming: true }), new AbortController().signal)
  assert.equal(turn.responseId, 'resp_sse_1')
  assert.equal(turn.text, 'Hi there.')
  assert.deepEqual(turn.reasoning, { text: 'Step 1. Done.', truncated: false })
  assert.equal(turn.finishReason, 'tool_calls')
  assert.deepEqual(turn.toolCalls, [{
    index: 0,
    callId: 'call_s',
    name: 'ping',
    argumentsText: '{"x":1}',
    arguments: { x: 1 }
  }])
  assert.deepEqual(turn.usage?.inputCache, { hitTokens: 10, missTokens: 40 })

  const missingTerminal = new DeepSeekResponsesAdapter({
    endpoint: 'https://api.deepseek.com',
    apiKey: 'fixture-key',
    fetch: async () => sseResponse([
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_sse_2"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"cut"}\n\n'
    ])
  })
  await assert.rejects(
    () => missingTerminal.complete(baseRequest({ streaming: true }), new AbortController().signal),
    error => error instanceof ModelProviderError && error.details?.reason === 'stream_missing_terminal_event'
  )

  const trailingData = new DeepSeekResponsesAdapter({
    endpoint: 'https://api.deepseek.com',
    apiKey: 'fixture-key',
    fetch: async () => sseResponse([
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_sse_3","status":"completed","output_text":"ok"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"late"}\n\n'
    ])
  })
  await assert.rejects(
    () => trailingData.complete(baseRequest({ streaming: true }), new AbortController().signal),
    error => error instanceof ModelProviderError && error.details?.reason === 'stream_data_after_terminal'
  )
})

test('completion facade and host model port route deepseek to /responses and standard to /chat/completions', async () => {
  const seenUrls: string[] = []
  const fakeFetch = async (url: string) => {
    seenUrls.push(url)
    if (url.endsWith('/responses')) {
      return jsonResponse({
        id: 'resp_route',
        status: 'completed',
        error: null,
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }]
      })
    }
    return jsonResponse({
      id: 'cmpl_route',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }]
    })
  }

  const deepseekFacade = createOpenAICompatibleCompletionFacade({
    endpoint: 'https://fixture.invalid/v1',
    apiKey: 'fixture-key',
    model: 'deepseek-flash',
    openAiCompatibilityProfile: 'deepseek',
    fetch: fakeFetch
  })
  assert.equal(await deepseekFacade.completeText({
    purpose: 'smoke',
    messages: [{ role: 'user', content: 'ping' }]
  }, new AbortController().signal), 'OK')

  const standardFacade = createOpenAICompatibleCompletionFacade({
    endpoint: 'https://fixture.invalid/v1',
    apiKey: 'fixture-key',
    model: 'fixture-model',
    openAiCompatibilityProfile: 'standard',
    fetch: fakeFetch
  })
  assert.equal(await standardFacade.completeText({
    purpose: 'smoke',
    messages: [{ role: 'user', content: 'ping' }]
  }, new AbortController().signal), 'OK')

  const deepseekPort = createHostModelPort({
    config: {
      openAiCompatibilityProfile: 'deepseek',
      openAiBaseUrl: 'https://fixture.invalid',
      apiKey: 'fixture-key',
      model: 'deepseek-flash'
    },
    fetch: fakeFetch
  })
  assert.equal((await deepseekPort.complete(baseRequest(), new AbortController().signal)).text, 'OK')

  assert.deepEqual(seenUrls, [
    'https://fixture.invalid/v1/responses',
    'https://fixture.invalid/v1/chat/completions',
    'https://fixture.invalid/responses'
  ])
})
