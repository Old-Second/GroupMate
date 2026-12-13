export function configText(config, key) {
    const value = config[key];
    return typeof value === 'string' ? value.trim() : '';
}
export function configBoolean(config, key, fallback = false) {
    return typeof config[key] === 'boolean' ? config[key] === true : fallback;
}
export function configInteger(config, key, fallback, minimum, maximum) {
    const value = config[key];
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.min(Math.max(Math.trunc(value), minimum), maximum)
        : fallback;
}
export function configNumber(config, key, minimum, maximum) {
    const value = config[key];
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.min(Math.max(value, minimum), maximum)
        : undefined;
}
export function configStringList(config, key) {
    const value = config[key];
    return Object.freeze(Array.isArray(value)
        ? value.filter((item) => typeof item === 'string')
        : []);
}
