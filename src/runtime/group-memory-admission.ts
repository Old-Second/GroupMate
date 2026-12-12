import { cultureKindV1 } from '../agent/contracts/CultureRecord.js'
import { memoryCredentialRejectionReasonV1 } from '../agent/memory/memory-candidate-pipeline.js'
import { memoryTextWithinLimits } from '../agent/memory/memory-resource-limits.js'
import { MEMORY_IDENTIFIER_PATTERN_V1, memoryBeliefRejectionReasonV1 } from '../agent/memory/memory-sensitive-category.js'

const COLLECTIVE = /^(?:本群|我们群|群内|全群)(?:禁止|不允许|允许|要求|约定|共同|习惯|主题偏好|语言约定|梗说明|每|成立于|偏好|喜欢|使用|活动|默认|鼓励|讨论|以|是一个|成员(?:都|共同|统一))/u
const PRIVATE = /(?:["“”「」『』]|\b\d{5,}\b|https?:|@|CQ:|电话|病史|糖尿病|癌症|抑郁症|诊断|收入|工资|债务|银行卡|性取向|性生活|私聊|小明|某人|个人信息|我(?!们群)|你|他|她|转述|模型(?:输出|回答)|姓名|微信|\b(?:salary|income|diagnosed|password|token)\b)/iu
const PERSONAL = /(?:住在|家住|家在|老家|籍贯|上班|就职|任职|工作于|就读|毕业于|年龄|岁|生日|男朋友|女朋友|对象|结婚|离婚|怀孕|民族|种族|国籍|性别|户口|残疾)/u
// A complete rule about topics. Neither a ban on people nor an appended clause gets this exception.
const TOPIC_BAN = /^(?:本群|我们群|群内|全群)(?:禁止|不允许)(?:讨论|谈论|聊)(?:宗教(?:信仰)?|政治(?:立场)?|党派|选举)(?:(?:、|和|及|与|或)(?:宗教(?:信仰)?|政治(?:立场)?|党派|选举)){0,3}(?:相关)?(?:话题|议题|内容)?[。！!]?$/u

/** Screen the full text before any display truncation, including candidates from earlier releases. */
export function admittedGroupText (value: string): string | null {
  const text = value.normalize('NFC').replace(/\r\n?/g, '\n').trim()
  if (!memoryTextWithinLimits(text) || Buffer.byteLength(text) > 800 || !COLLECTIVE.test(text)) return null
  // Keep the original evidence. Use a separate folded view to find split words and full-width identifiers.
  const folded = text.normalize('NFKC').replace(/\p{Cf}/gu, '')
  const compact = folded.replace(/\s+/gu, '')
  if (memoryCredentialRejectionReasonV1(text) !== null ||
      [folded, compact].some(view => PRIVATE.test(view) || PERSONAL.test(view) ||
        MEMORY_IDENTIFIER_PATTERN_V1.test(view))) return null
  if (!TOPIC_BAN.test(compact) && [folded, compact.replace(/[·._-]/gu, '')].some(view =>
    memoryBeliefRejectionReasonV1(view) !== null || /政治|信佛|信教|教派|教友|教会成员/u.test(view))) return null
  return text
}

export function groupRecordAllowed (record: { readonly kind: string, readonly text: string }, cultureEnabled: boolean): boolean {
  return admittedGroupText(record.text) !== null &&
    (cultureEnabled || record.kind !== 'group_culture' || cultureKindV1(record.text) === null)
}
