import { limitString, maskQQ } from './common-text-helpers.js'
import { safePromptName } from './web-request-guards.js'

export interface PromptRecord {
  readonly name: string
  readonly content: string
}

export interface CloudPromptSummary {
  readonly title: string
  readonly qq: string
  readonly createTime: string
  readonly r18: boolean
  readonly use: string
}

export interface CloudPromptDetail {
  readonly title: string
  readonly prompt: string
  readonly description: string
  readonly r18: boolean
  readonly qq: string
  readonly use: string
}

export const CLOUD_PROMPT_BASE_URL = 'https://prompt.ikechan8370.com/prompt'

export function parsePromptNameCommand (msg: string, prefixPattern: RegExp): string {
  return msg.replace(prefixPattern, '').trim()
}

export function formatLocalPromptList (
  defaultPromptContent: string,
  localPrompts: readonly PromptRecord[]
): readonly string[] {
  const all: readonly PromptRecord[] = [
    { name: 'API默认', content: defaultPromptContent },
    ...localPrompts
  ]
  return all.map(item => `《${item.name}》\n${limitString(item.content, 100)}`)
}

export function formatPromptDetail (prompt: PromptRecord): string {
  return `《${prompt.name}》\n${limitString(prompt.content, 500)}`
}

export function formatCloudPromptDetail (detail: CloudPromptDetail): string {
  return `设定名称：【${detail.title}】\n贡献者：${detail.qq}\n作者备注：${detail.description}\n是否r18：${detail.r18 ? '是' : '否'}\n建议使用场景：${detail.use}\n设定内容预览：${limitString(detail.prompt, 500)}`
}

export function parseBrowsePromptQuery (msg: string): {
  readonly search: string
  readonly page: number
  readonly url: string
} {
  let search = msg.replace(/^#(chatgpt|ChatGPT)(在线)?(浏览|查找)设定/, '')
  const split = search.split('页码')
  let page = 1
  if (split.length > 1) {
    search = split[0] ?? ''
    const parsedPage = Number.parseInt(split[1] ?? '1', 10)
    page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1
  }
  const url = `${CLOUD_PROMPT_BASE_URL}/list?search=${encodeURIComponent(search)}&page=${page - 1}`
  return { search, page, url }
}

export function formatCloudPromptList (
  content: readonly CloudPromptSummary[],
  pageNumber: number,
  totalElements: number
): string {
  let output = '| 【设定名称】 |  上传者QQ  |  上传时间  ｜  是否R18  ｜  使用场景  ｜\n'
  output += '----------------------------------------------------------------------------------------\n'
  for (const item of content) {
    output += `|  【${item.title}】  |  ${maskQQ(item.qq)}  | ${item.createTime} | ${String(item.r18)} | ${item.use}｜\n`
  }
  output += '**************************************************************************\n'
  output += `                       当前为第${pageNumber + 1}页，共${totalElements}个设定\n`
  output += `                       您可以使用#chatgpt浏览设定页码${pageNumber + 2}跳转到第${pageNumber + 2}页\n`
  return output
}

export function buildCloudPromptUrl (name: string, ownerQq?: string): string {
  const encodedName = encodeURIComponent(name)
  if (ownerQq !== undefined) {
    return `${CLOUD_PROMPT_BASE_URL}?name=${encodedName}&qq=${encodeURIComponent(ownerQq)}`
  }
  return `${CLOUD_PROMPT_BASE_URL}?name=${encodedName}`
}

export function validateLocalPromptName (name: string | null | undefined): boolean {
  return Boolean(name && safePromptName(name))
}

export function buildPromptExamples (
  values: Readonly<Record<string, unknown>>
): readonly { readonly user: unknown, readonly bot: unknown }[] {
  const examples: { readonly user: unknown, readonly bot: unknown }[] = []
  for (let i = 1; i < 4; i++) {
    const userVal = values[`chatExampleUser${i}`]
    if (userVal) {
      examples.push({
        user: userVal,
        bot: values[`chatExampleBot${i}`]
      })
    }
  }
  return examples
}
