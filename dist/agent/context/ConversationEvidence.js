/** Exact sentence boundaries and conservative qualification cues, never a fact classifier. */
export function* iterateConversationSentences(text) {
    for (const match of text.matchAll(/[^。！？\n]+[。！？]?/gu))
        yield match[0];
}
export function conversationSentences(text) {
    return Object.freeze([...iterateConversationSentences(text)]);
}
export function isConversationQualification(text) {
    return /(?:不|没|未|否|更正|改为|改成|取消|撤回|后来|其实|\b(?:not|never|no|correction|instead|changed)\b)/iu.test(text);
}
