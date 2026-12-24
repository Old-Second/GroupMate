/**
 * Shared identifier and filename guards for active QQ prompt and user-cache
 * paths. Legacy Fastify management panel guards (sessions, one-time codes,
 * Guoba relay, and cache-page href stems) were removed when `server/` was
 * permanently retired.
 */
/** QQ identifiers used as user cache file stems. */
export const WEB_ACTOR_ID_PATTERN = /^[0-9]{5,15}$/;
export const WEB_PROMPT_NAME_MAX_LENGTH = 64;
function nonEmptyString(value, maximumLength) {
    if (typeof value !== 'string' || value.length === 0 || value.length > maximumLength)
        return null;
    return value;
}
/**
 * A QQ identifier used as a cache file stem. The host hands these over as either
 * a number or a string, so both are accepted and normalised to text.
 */
export function safeActorId(value) {
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value <= 0)
            return null;
        return safeActorId(String(value));
    }
    const text = nonEmptyString(value, 15);
    if (text === null || !WEB_ACTOR_ID_PATTERN.test(text))
        return null;
    return text;
}
/**
 * A prompt file stem. Prompt names are user-facing and routinely Chinese, so the
 * guard is a rejection list rather than an alphabet: path separators, drive
 * colons, control characters and any leading dot are refused, which is enough to
 * keep `path.join` inside the prompts directory.
 */
export function safePromptName(value) {
    const text = nonEmptyString(value, WEB_PROMPT_NAME_MAX_LENGTH);
    if (text === null)
        return null;
    const name = text.trim();
    if (name === '' || name.length > WEB_PROMPT_NAME_MAX_LENGTH)
        return null;
    if (/[\u0000-\u001f\u007f/\\:]/.test(name))
        return null;
    if (name.startsWith('.'))
        return null;
    return name;
}
