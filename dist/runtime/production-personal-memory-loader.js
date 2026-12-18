import { types as utilTypes } from 'node:util';
const MODES = new Set([
    'off', 'explicit', 'shadow', 'automatic'
]);
function currentMode(source) {
    try {
        const value = Reflect.apply(source, undefined, []);
        return typeof value === 'string' && MODES.has(value)
            ? value
            : null;
    }
    catch {
        return null;
    }
}
function runtimeModule(value) {
    if (value === null || typeof value !== 'object' || utilTypes.isProxy(value)) {
        throw new TypeError('production personal memory module is invalid');
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, 'createProductionPersonalMemoryRuntimeV1');
    if (descriptor === undefined || !Object.hasOwn(descriptor, 'value') ||
        typeof descriptor.value !== 'function' || utilTypes.isProxy(descriptor.value)) {
        throw new TypeError('production personal memory module is invalid');
    }
    return value;
}
export async function initializeProductionPersonalMemoryRuntimeV1(options) {
    const mode = currentMode(options.deploymentMode);
    if (mode === null || mode === 'off')
        return null;
    const loadModule = options.loadModule ?? (async () => (await import('./production-personal-memory-runtime.js')));
    const module = runtimeModule(await loadModule());
    return await module.createProductionPersonalMemoryRuntimeV1(Object.freeze({
        botInstanceId: options.botInstanceId,
        storageDirectory: options.storageDirectory,
        deploymentMode: options.deploymentMode,
        recallMaxItems: options.recallMaxItems,
        recallMaxTokens: options.recallMaxTokens,
        recallTimeoutMs: options.recallTimeoutMs,
        ...(options.candidateModel === undefined ? {} : { candidateModel: options.candidateModel }),
        ...(options.candidateBot === undefined ? {} : { candidateBot: options.candidateBot }),
        ...(options.candidateAdmission === undefined ? {} : { candidateAdmission: options.candidateAdmission }),
        ...(options.derivedIndexFailure === undefined ? {} : { derivedIndexFailure: options.derivedIndexFailure }),
        ...(options.groupLearningEnabled === undefined ? {} : { groupLearningEnabled: options.groupLearningEnabled }),
        ...(options.groupLearningImplicitApproval === undefined
            ? {}
            : { groupLearningImplicitApproval: options.groupLearningImplicitApproval }),
        ...(options.groupLearningSilentApproval === undefined
            ? {}
            : { groupLearningSilentApproval: options.groupLearningSilentApproval }),
        ...(options.groupLearningDiagnostic === undefined ? {} : { groupLearningDiagnostic: options.groupLearningDiagnostic }),
        ...(options.cognitionConfig === undefined ? {} : { cognitionConfig: options.cognitionConfig }),
        ...(options.cognitionDiagnostic === undefined ? {} : { cognitionDiagnostic: options.cognitionDiagnostic }),
        ...(options.getMasterIds === undefined ? {} : { getMasterIds: options.getMasterIds })
    }));
}
