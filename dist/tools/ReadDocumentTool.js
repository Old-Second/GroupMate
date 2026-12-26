import { createHash } from 'node:crypto';
import { MAX_DEEPSEEK_DOCUMENT_BYTES } from '../runtime/tools/deepseek-tool-client.js';
import { clipToolTextByBytes, configurationFailure, invalidArguments, isToolResult, readOnlyDefinition, request, textResult, upstreamFailure } from './query-tool-support.js';
const inputSchema = {
    type: 'object',
    properties: {
        url: { type: 'string' },
        fileId: { type: 'string' },
        filename: { type: 'string' }
    },
    required: ['url', 'fileId', 'filename'],
    additionalProperties: false
};
const OPEN_DOCUMENT_POLICY = Object.freeze({
    kind: 'open_http',
    maxBytes: MAX_DEEPSEEK_DOCUMENT_BYTES,
    allowedContentTypes: Object.freeze([
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-powerpoint',
        'image/*',
        'application/octet-stream'
    ])
});
const MAX_OUTPUT_CHARS = 12_000;
function guessMimeType(filename, contentType) {
    const lower = filename.toLowerCase();
    if (lower.endsWith('.pdf'))
        return 'application/pdf';
    if (lower.endsWith('.docx'))
        return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (lower.endsWith('.doc'))
        return 'application/msword';
    if (lower.endsWith('.pptx'))
        return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    if (lower.endsWith('.ppt'))
        return 'application/vnd.ms-powerpoint';
    if (lower.endsWith('.png'))
        return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg'))
        return 'image/jpeg';
    if (lower.endsWith('.webp'))
        return 'image/webp';
    return contentType !== '' ? contentType : 'application/octet-stream';
}
export function createReadDocumentTool(options) {
    return readOnlyDefinition({
        name: 'readDocument',
        description: '读取公开 URL 或当前群/私聊文件（PDF/Word/PPT/图片）的文字与版面内容。url 与 fileId 至少填一个，无需填的传空串。',
        inputSchema,
        network: 'open_http',
        timeoutMs: 30_000,
        retrySafe: true,
        resourceKeys: input => {
            const url = String(input.url ?? '').trim();
            const fileId = String(input.fileId ?? '').trim();
            const digest = createHash('sha256').update(url !== '' ? `url:${url}` : `file:${fileId}`, 'utf8').digest('hex').slice(0, 32);
            return Object.freeze([`doc:${digest}`]);
        },
        execute: async (input, context) => {
            if (options.deepseekClient === undefined || !options.deepseekClient.isConfigured()) {
                return configurationFailure('DeepSeek OCR 服务尚未配置。');
            }
            let targetUrl = String(input.url ?? '').trim();
            let filename = String(input.filename ?? '').trim() || 'document.pdf';
            const fileId = String(input.fileId ?? '').trim();
            if (targetUrl === '' && fileId !== '') {
                if (options.resolveFileUrl === undefined) {
                    return configurationFailure('当前宿主不支持解析群文件地址。');
                }
                const resolved = await options.resolveFileUrl({
                    fileId,
                    ...(context.facts.channel.kind === 'group' ? { groupId: context.facts.channel.groupId } : {}),
                    signal: context.signal
                });
                if (resolved === null)
                    return upstreamFailure('未能获取该文件的下载地址。', false);
                targetUrl = resolved.url;
                if (resolved.filename !== '')
                    filename = resolved.filename;
            }
            if (targetUrl === '')
                return invalidArguments('请提供文档链接或文件编号。');
            const downloaded = await request(options.policyFetch, {
                url: targetUrl,
                policy: OPEN_DOCUMENT_POLICY,
                timeoutMs: 20_000,
                signal: context.signal
            });
            if (isToolResult(downloaded))
                return downloaded;
            if (downloaded.status < 200 || downloaded.status >= 300) {
                return upstreamFailure('文档下载失败。');
            }
            const ocr = await options.deepseekClient.ocrDocument({
                bytes: downloaded.body,
                filename,
                mimeType: guessMimeType(filename, downloaded.contentType)
            }, context.signal);
            if (!ocr.ok) {
                return upstreamFailure(ocr.message, ocr.code === 'timeout' || ocr.code === 'http_error');
            }
            const text = ocr.data.text;
            const clipped = clipToolTextByBytes(text, 14_000);
            return textResult(clipped);
        }
    });
}
