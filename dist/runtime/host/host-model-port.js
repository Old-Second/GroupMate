import { DeepSeekResponsesAdapter } from '../../agent/model/deepseek-responses-adapter.js';
import { ModelProviderError } from '../../agent/model/model-adapter.js';
import { OpenAICompatibleAdapter } from '../../agent/model/openai-compatible-adapter.js';
import { resolveOpenAICompatibleModelRuntimeConfig } from '../model-runtime-config.js';
import { MODEL_TASK_POLICIES, resolveTaskOutputLimit, resolveTierReasoningOptions } from '../reasoning-tier.js';
import { finiteInteger, normalizedText } from './host-config-values.js';
const SUGGESTION_TIMEOUT_MS = 5_000;
export function createHostModelPort(dependencies) {
    const config = dependencies.config;
    const selected = resolveOpenAICompatibleModelRuntimeConfig({
        openAiCompatibilityProfile: config.openAiCompatibilityProfile
    });
    const endpoint = normalizedText(config.openAiBaseUrl, 2_048);
    const apiKey = normalizedText(config.apiKey, 16_384);
    const getAdapter = () => {
        const current = resolveOpenAICompatibleModelRuntimeConfig({
            openAiCompatibilityProfile: config.openAiCompatibilityProfile
        });
        if (current.configuredProfile !== selected.configuredProfile ||
            normalizedText(config.openAiBaseUrl, 2_048) !== endpoint ||
            normalizedText(config.apiKey, 16_384) !== apiKey) {
            throw new ModelProviderError({
                code: 'provider_invalid_request',
                stage: 'model.configuration',
                retryable: false,
                userMessage: 'API 配置已变更，请重启机器人后再试。',
                details: Object.freeze({ reason: 'model_transport_configuration_changed' })
            });
        }
        if (selected.configuredProfile === 'deepseek') {
            return new DeepSeekResponsesAdapter({
                endpoint,
                apiKey,
                fetch: dependencies.fetch
            });
        }
        return new OpenAICompatibleAdapter({
            endpoint,
            apiKey,
            profile: selected.profile,
            fetch: dependencies.fetch
        });
    };
    return Object.freeze({
        requestIdentity: request => getAdapter().requestIdentity(request),
        complete: async (request, signal) => {
            const prepared = dependencies.transformRequest !== undefined
                ? await dependencies.transformRequest(request, signal)
                : request;
            return await getAdapter().complete(prepared, signal);
        },
        async generate({ prompt, response }, signal) {
            const controller = new AbortController();
            const forwardAbort = () => controller.abort(signal?.reason);
            if (signal?.aborted === true)
                forwardAbort();
            else
                signal?.addEventListener('abort', forwardAbort, { once: true });
            const lightweightReasoning = resolveTierReasoningOptions(config, 'lightweight');
            const baseTimeoutMs = lightweightReasoning.enabled ? 15_000 : SUGGESTION_TIMEOUT_MS;
            const timeoutMs = Math.min(finiteInteger(config.defaultTimeoutMs, 120_000, 1, 120_000), baseTimeoutMs);
            const timer = setTimeout(() => {
                controller.abort(new DOMException('suggestion generation timed out', 'TimeoutError'));
            }, timeoutMs);
            timer.unref?.();
            try {
                const outputLimit = resolveTaskOutputLimit('suggestion', lightweightReasoning);
                const turn = await getAdapter().complete(Object.freeze({
                    model: normalizedText(config.model, 256),
                    messages: Object.freeze([
                        Object.freeze({
                            role: 'system',
                            content: 'Generate at most three short next-turn suggestions in the user language, one per line. Do not answer the conversation.'
                        }),
                        Object.freeze({
                            role: 'user',
                            content: `User:\n${normalizedText(prompt, 4_096)}\n\nAssistant:\n${normalizedText(response, 4_096)}`
                        })
                    ]),
                    tools: Object.freeze([]),
                    toolMode: 'disabled',
                    streaming: false,
                    maxOutputTokens: outputLimit,
                    reasoning: lightweightReasoning,
                    temperature: MODEL_TASK_POLICIES.suggestion.temperature
                }), controller.signal);
                return Object.freeze(turn.text.split(/\r?\n/).filter(Boolean));
            }
            finally {
                clearTimeout(timer);
                signal?.removeEventListener('abort', forwardAbort);
            }
        }
    });
}
