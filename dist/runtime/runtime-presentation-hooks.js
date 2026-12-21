import { normalizeReasoningView } from './presentation/reply-content.js';
export { UNAVAILABLE_TTS_REPLY_PORT } from './presentation/yunzai-tts-reply-port.js';
export { UNAVAILABLE_GROUPMATE_PICTURE_RENDERER } from './presentation/groupmate-picture-renderer.js';
function normalizeText(value) {
    return value.trim().normalize('NFC');
}
function separateInlineThinking(text) {
    const blocks = [];
    // 只摘掉 <think> 段本身；它之前和多段之间的正文都属于最终回复，不能丢。
    const body = text.replace(/<think>(.*?)<\/think>/gs, (_full, inner) => {
        blocks.push(inner);
        return '';
    });
    if (blocks.length === 0)
        return Object.freeze({ text, thinking: '' });
    return Object.freeze({ text: body, thinking: blocks.join('\n') });
}
export function processInlineThinking(input) {
    const inline = separateInlineThinking(input.text);
    return {
        text: inline.text.trim(),
        thinking_text: (input.thinking_text ?? '') + inline.thinking.trim()
    };
}
export function createRuntimePresentationHooks(adapters) {
    const hooks = {
        async postprocess({ text }) {
            let current = text;
            let thinking = '';
            for (const processor of await adapters.loadPostprocessors()) {
                const output = await processor.processInner({
                    text: current,
                    ...(thinking === '' ? {} : { thinking_text: thinking })
                });
                current = typeof output.text === 'string' ? output.text : '';
                thinking = typeof output.thinking_text === 'string' ? output.thinking_text : thinking;
            }
            const inline = separateInlineThinking(current);
            current = inline.text;
            if (inline.thinking !== '')
                thinking += inline.thinking;
            const reasoningView = normalizeReasoningView({
                text: thinking,
                truncated: false
            });
            return Object.freeze({
                text: normalizeText(current),
                ...(reasoningView === undefined ? {} : { reasoningView })
            });
        },
        convertText: async (input) => Object.freeze([...(await adapters.convertText(input))]),
        notifyResponsePost: (input) => adapters.notifyResponsePost(input)
    };
    return Object.freeze(hooks);
}
export const PLAIN_TEXT_PRESENTATION_HOOKS = Object.freeze({
    postprocess: async ({ text }) => {
        const inline = separateInlineThinking(text);
        const reasoningView = normalizeReasoningView({
            text: inline.thinking,
            truncated: false
        });
        return Object.freeze({
            text: normalizeText(inline.text),
            ...(reasoningView === undefined ? {} : { reasoningView })
        });
    },
    convertText: async ({ text }) => Object.freeze([{ kind: 'text', text }]),
    notifyResponsePost: () => undefined
});
