import { QQ_FACE_NAME_TO_ID } from '../dist/runtime/qq-face-table.js'
// import {segment} from "oicq";
export const faceMapReverse = QQ_FACE_NAME_TO_ID

export async function convertFaces (msg, handleAt = false, e) {
  handleAt = e?.isGroup && handleAt
  let groupMembers
  const groupCardQQMap = new Map()
  let sortedNames = []
  if (handleAt) {
    try {
      groupMembers = e.bot.gml.get(e.group_id)
    } catch {
      // Missing group member map falls back to literal text.
    }
    if (groupMembers) {
      for (const key of groupMembers.keys()) {
        const userInfo = groupMembers.get(key)
        if (!userInfo) continue
        if (userInfo.card) {
          groupCardQQMap.set(String(userInfo.card), userInfo.user_id)
        }
        if (userInfo.nickname) {
          groupCardQQMap.set(String(userInfo.nickname), userInfo.user_id)
        }
      }
      sortedNames = [...groupCardQQMap.keys()].filter(Boolean).sort((a, b) => b.length - a.length)
    }
  }
  let tmpMsg = ''
  let tmpFace = ''
  let foundFace = false
  const msgs = []
  for (let i = 0; i < msg.length; i++) {
    if (msg[i] === '[' && !foundFace) {
      foundFace = true
      tmpFace = ''
      continue
    }
    if (!foundFace) {
      if (handleAt && msg[i] === '@' && sortedNames.length > 0) {
        const matchedName = sortedNames.find(name => msg.startsWith(name, i + 1))
        if (matchedName !== undefined) {
          const qq = groupCardQQMap.get(matchedName)
          const rawCard = groupMembers?.get(qq)?.card
          const card = (typeof rawCard === 'string' && rawCard.trim() !== '') ? rawCard.trim() : matchedName
          if (tmpMsg) {
            msgs.push(tmpMsg)
            tmpMsg = ''
          }
          msgs.push(segment.at(qq, card, false))
          i += matchedName.length
          continue
        }
      }
      tmpMsg += msg[i]
    } else {
      if (msg[i] !== ']') {
        tmpFace += msg[i]
      } else {
        foundFace = false
        const strippedFace = tmpFace.replace(/^\/+/, '')
        if (faceMapReverse[tmpFace] || faceMapReverse['/' + tmpFace] || faceMapReverse[strippedFace]) {
          if (tmpMsg) {
            msgs.push(tmpMsg)
          }
          msgs.push(segment.face(parseInt(faceMapReverse[tmpFace] || faceMapReverse['/' + tmpFace] || faceMapReverse[strippedFace])))
          tmpMsg = ''
        } else {
          tmpMsg += `[${tmpFace}]`
        }
        tmpFace = ''
      }
    }
  }
  if (tmpMsg) {
    msgs.push(tmpMsg)
  }
  if (foundFace) {
    msgs.push(`[${tmpFace}`)
  }
  return msgs
}

export function testConvertFaces () {
  const toTest = [
    '你好啊[/微笑][惊讶]哈哈[/拜谢]'
  ]
  toTest.forEach(t => {
    console.log(convertFaces(t))
  })
}

// testConvertFaces()
