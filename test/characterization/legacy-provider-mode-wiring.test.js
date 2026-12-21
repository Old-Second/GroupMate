import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const runtimeModeFiles = [
  'src/runtime/yunzai-management-controller.ts',
  'apps/history.js'
]

async function readProjectFile (path) {
  return readFile(new URL(`../../${path}`, import.meta.url), 'utf8')
}

test('only legacy management surfaces retain guarded provider mode reads', async () => {
  const chatSource = await readProjectFile('apps/chat.js')
  assert.doesNotMatch(chatSource, /provider-mode-policy\.js/)
  assert.doesNotMatch(chatSource, /redis\.(?:get|set)\(['`]CHATGPT:USE['`]/)

  for (const path of runtimeModeFiles) {
    const source = await readProjectFile(path)
    assert.match(
      source,
      /provider-mode-policy\.js/,
      `${path} must import the provider mode policy`
    )

    const modeReadLines = source.split('\n').filter(line =>
      line.includes("redis.get('CHATGPT:USE')")
    )
    assert.ok(modeReadLines.length > 0, `${path} must retain a characterized mode read`)
    for (const line of modeReadLines) {
      assert.match(
        line,
        /resolveProviderModeForRuntime/,
        `${path} has an unguarded global mode read: ${line.trim()}`
      )
    }
  }
})

test('production chat ignores user provider mode while management avoids migration writes', async () => {
  const chatSource = await readProjectFile('apps/chat.js')
  const managementSource = await readProjectFile('src/runtime/yunzai-management-controller.ts')
  const managementShell = await readProjectFile('apps/management.js')

  assert.doesNotMatch(chatSource, /resolveProviderModeForRuntime|userData\.mode/)
  assert.doesNotMatch(chatSource, /redis\.(?:get|set)\(['`]CHATGPT:USE['`]/)
  assert.doesNotMatch(managementShell, /redis\.(?:get|set)\(['`]CHATGPT:USE['`]/)
  assert.match(managementSource, /resolveProviderMode\(redisConfig\.useMode\)/)
  assert.doesNotMatch(
    managementSource,
    /redis\.set\('CHATGPT:USE',\s*redisConfig\.useMode\)/
  )
  assert.doesNotMatch(
    managementSource,
    /redis\.set\('CHATGPT:USE',\s*'(?:api3|bing|browser|claude2?|gemini|qwen|chatglm4?|xh|azure)'\)/
  )
})

test('runtime migration logging is fixed metadata without raw mode or actor fields', async () => {
  const policySource = await readProjectFile('src/runtime/provider-mode-policy.ts')

  assert.match(policySource, /event: 'provider\.mode\.migrated'/)
  assert.match(policySource, /migrated: true/)
  assert.doesNotMatch(policySource, /userId|groupId|rawMode|storedMode/)
})
