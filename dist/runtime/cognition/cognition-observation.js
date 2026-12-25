import { types as utilTypes } from 'node:util';
let configuredPort = null;
function validPort(value) {
    if (value === null || typeof value !== 'object' || utilTypes.isProxy(value))
        return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, 'observe');
    return descriptor !== undefined && Object.hasOwn(descriptor, 'value') &&
        typeof descriptor.value === 'function' && !utilTypes.isProxy(descriptor.value);
}
export function configureProductionCognitionObservationPort(port) {
    if (configuredPort !== null || !validPort(port)) {
        throw new Error('群认知观察端口已配置或无效。');
    }
    configuredPort = port;
}
export function observeProductionCognitionGroupMessage(event) {
    try {
        configuredPort?.observe(event);
    }
    catch { /* observation is a side channel: never throw into host */ }
}
