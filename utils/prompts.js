import _ from 'lodash'
import fs from 'fs'
import path from 'node:path'
import { mkdirs } from './common.js'
import { resolvePluginPath } from '../dist/runtime/plugin-context.js'
import { safePromptName } from '../dist/runtime/web-request-guards.js'

const promptsDirectory = resolvePluginPath('prompts')

// 设定名直接作为文件名使用，这里在写入/删除的落地点统一拒绝可越界的名字，
// 使 Web 入口和 QQ 命令入口共用同一道校验。
function promptFileStem (name) {
  const safe = safePromptName(name)
  if (!safe) throw new TypeError('prompt name is invalid')
  return safe
}

export function readPrompts () {
  let prompts = []
  if (fs.existsSync(promptsDirectory)) {
    const files = fs.readdirSync(promptsDirectory)
    const txtFiles = files.filter(file => file.endsWith('.txt'))
    txtFiles.forEach(txtFile => {
      let name = txtFile.endsWith('.txt') ? txtFile.slice(0, -4) : txtFile
      const content = fs.readFileSync(path.join(promptsDirectory, txtFile), 'utf8')
      let example = []
      try {
        const examplePath = path.join(promptsDirectory, `${name}_example.json`)
        if (fs.existsSync(examplePath)) {
          example = fs.readFileSync(examplePath, 'utf8')
          example = JSON.parse(example)
        }
      } catch (err) {
        logger.debug(err)
      }
      prompts.push({
        name,
        content,
        example
      })
    })
  }
  return prompts
}

export function getPromptByName (name) {
  if (!name) {
    return null
  }
  let prompts = readPrompts()
  let hits = prompts.filter(p => p.name.trim() === name.trim())
  if (hits && hits.length > 0) {
    return hits[0]
  } else {
    return null
  }
}

export function saveOnePrompt (name, content, examples) {
  const stem = promptFileStem(name)
  mkdirs(promptsDirectory)
  let filePath = path.join(promptsDirectory, `${stem}.txt`)
  fs.writeFileSync(filePath, content)
  if (examples) {
    let examplePath = path.join(promptsDirectory, `${stem}_example.json`)
    fs.writeFileSync(examplePath, JSON.stringify(examples))
  }
}

export function deleteOnePrompt (name) {
  const stem = promptFileStem(name)
  mkdirs(promptsDirectory)
  let filePath = path.join(promptsDirectory, `${stem}.txt`)
  let deleted = false
  try {
    fs.unlinkSync(filePath)
    deleted = true
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  try {
    let examplePath = path.join(promptsDirectory, `${stem}_example.json`)
    fs.unlinkSync(examplePath)
  } catch (err) {}
  return deleted
}
