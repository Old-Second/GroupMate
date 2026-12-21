import { types as utilTypes } from 'node:util';
let configuredPort = null;
function hasFunctionProp(value, key) {
    if (value === null || typeof value !== 'object' || utilTypes.isProxy(value))
        return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    return desc !== undefined && Object.hasOwn(desc, 'value') &&
        typeof desc.value === 'function' && !utilTypes.isProxy(desc.value);
}
export function configureProductionGroupReportPortV1(port) {
    if (configuredPort !== null || !hasFunctionProp(port, 'handle')) {
        throw new Error('群聊日报端口已配置或无效。');
    }
    configuredPort = port;
}
export function productionGroupReportGatewayV1() {
    return Object.freeze({
        async handle(input) {
            if (configuredPort === null) {
                await input.replyText('群聊日报服务尚未初始化。');
                return true;
            }
            return await configuredPort.handle(input);
        }
    });
}
