import { types as utilTypes } from 'node:util';
let configuredObservationPort = null;
let configuredCommandPort = null;
function hasFunctionProp(value, key) {
    if (value === null || typeof value !== 'object' || utilTypes.isProxy(value))
        return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    return desc !== undefined && Object.hasOwn(desc, 'value') &&
        typeof desc.value === 'function' && !utilTypes.isProxy(desc.value);
}
export function configureProductionStickerObservationPortV1(port) {
    if (configuredObservationPort !== null || !hasFunctionProp(port, 'observe')) {
        throw new Error('群表情观察端口已配置或无效。');
    }
    configuredObservationPort = port;
}
export function observeProductionStickerEventV1(event) {
    try {
        configuredObservationPort?.observe(event);
    }
    catch { /* passive side channel must never throw to host */ }
}
export function configureProductionStickerCommandPortV1(port) {
    if (configuredCommandPort !== null || !hasFunctionProp(port, 'handle')) {
        throw new Error('群表情命令端口已配置或无效。');
    }
    configuredCommandPort = port;
}
export function productionStickerCommandGatewayV1() {
    return Object.freeze({
        async handle(input) {
            if (configuredCommandPort === null) {
                await input.replyText('群表情包服务尚未初始化。');
                return true;
            }
            return await configuredCommandPort.handle(input);
        }
    });
}
