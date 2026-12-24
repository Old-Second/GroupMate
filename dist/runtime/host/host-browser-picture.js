import { createBrowserRenderPorts } from '../presentation/browser-render-ports.js';
import { createGroupMatePictureRenderer, createLive2dAssetResolver } from '../presentation/groupmate-picture-renderer.js';
import { createCloudScreenshotPort, createRemoteGroupMatePictureRenderer, createRemotePicturePagePort } from '../presentation/remote-picture-renderer.js';
import { normalizedText } from './host-config-values.js';
export function createHostBrowserRenderPorts(dependencies) {
    const config = dependencies.config;
    return createBrowserRenderPorts({
        manager: dependencies.manager,
        timeout: () => config.chromeTimeoutMS,
        closeRemoteBrowser: () => config.closeBrowserAfterRender !== false,
        onRelease: event => dependencies.logger.info(event)
    });
}
export function createHostPictureRenderer(dependencies) {
    const config = dependencies.config;
    const browserPorts = dependencies.browserPorts ?? createHostBrowserRenderPorts(dependencies);
    const remotePictureRenderer = Object.freeze({
        async render(input, signal) {
            const page = createRemotePicturePagePort({
                baseUrl: normalizedText(config.viewHost, 2_048),
                fetch: dependencies.fetch
            });
            if (page === null) {
                return Object.freeze({ kind: 'not_rendered', code: 'remote_base_url_invalid' });
            }
            const cloud = config.cloudRender === true
                ? createCloudScreenshotPort({
                    baseUrl: normalizedText(config.cloudTranscode, 2_048),
                    fetch: dependencies.fetch
                })
                : null;
            return await createRemoteGroupMatePictureRenderer({
                page,
                localBrowser: browserPorts.remote,
                cloud,
                chatViewWidth: () => config.chatViewWidth
            }).render(input, signal);
        }
    });
    return createGroupMatePictureRenderer({
        template: dependencies.template,
        browser: browserPorts.local,
        remote: remotePictureRenderer,
        live2dAssets: createLive2dAssetResolver(dependencies.live2dDirectory),
        chatViewWidth: () => config.chatViewWidth,
        appearance: () => ({
            botName: normalizedText(config.chatViewBotName, 80, normalizedText(config.assistantLabel, 80, 'GroupMate')),
            toneStyle: normalizedText(config.toneStyle, 32, 'Creative')
        })
    });
}
