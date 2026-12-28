import { types as utilTypes } from 'node:util';
let configuredPort = null;
function hasFunctionProp(value, key) {
    if (value === null || typeof value !== 'object' || utilTypes.isProxy(value))
        return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    return desc !== undefined && Object.hasOwn(desc, 'value') &&
        typeof desc.value === 'function' && !utilTypes.isProxy(desc.value);
}
export function configureProductionWebPreviewPortV1(port) {
    if (configuredPort !== null || !hasFunctionProp(port, 'handleCommand') || !hasFunctionProp(port, 'observeGroupMessage')) {
        throw new Error('安全网页预览端口已配置或无效。');
    }
    configuredPort = port;
}
export function productionWebPreviewGatewayV1() {
    return Object.freeze({
        async handleCommand(input) {
            if (configuredPort === null) {
                await input.replyText('网页预览服务尚未初始化。');
                return true;
            }
            return await configuredPort.handleCommand(input);
        },
        async observeGroupMessage(input) {
            if (configuredPort === null)
                return;
            await configuredPort.observeGroupMessage(input);
        }
    });
}
