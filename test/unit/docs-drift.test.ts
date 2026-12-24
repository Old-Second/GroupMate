import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import ts from 'typescript'
import { CONFIGURABLE_TOOL_NAMES } from '../../src/runtime/tools/tool-availability.js'

const ROOT = process.cwd()

const CORE_COMMAND_APP_MARKERS: Readonly<Record<string, string>> = Object.freeze({
  'approval.js': '确认',
  'bym.js': 'enableBYM',
  'chat.js': '#chat1',
  'diagnostics.js': '#GroupMate诊断',
  'help.js': '#GroupMate帮助',
  'history.js': '#chatgpt导出聊天记录',
  'update.js': '#GroupMate更新'
})

function parseFirstMarkdownTable (markdown: string): string[][] {
  const lines = markdown.split('\n')
  const rows: string[][] = []
  let inTable = false
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.startsWith('|')) {
      inTable = true
      rows.push(line.slice(1, line.endsWith('|') ? -1 : undefined).split('|').map(cell => cell.trim()))
    } else if (inTable) {
      break
    }
  }
  return rows
}

function countPluginRules (relativePath: string): number {
  const filePath = path.join(ROOT, relativePath)
  const source = readFileSync(filePath, 'utf8')
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)
  let ruleCount: number | null = null
  function visit (node: ts.Node): void {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'rule' &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      ruleCount = node.initializer.elements.length
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  assert.notEqual(ruleCount, null, `Could not find rule array in ${relativePath}`)
  return ruleCount!
}

function collectJsonStrings (value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonStrings(item, out)
    return out
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) collectJsonStrings(item, out)
  }
  return out
}

test('docs/tools.md summary table matches CONFIGURABLE_TOOL_NAMES one-for-one', () => {
  const markdown = readFileSync(path.join(ROOT, 'docs/tools.md'), 'utf8')
  const rows = parseFirstMarkdownTable(markdown)
  assert.ok(rows.length >= 3, 'docs/tools.md summary table must exist')
  const dataRows = rows.slice(2)
  const documentedTools: string[] = []
  for (const row of dataRows) {
    assert.ok(row.length >= 3, `Malformed row in docs/tools.md: ${row.join(' | ')}`)
    const names = row[1].split(/[、,\s]+/).map(item => item.trim()).filter(Boolean)
    documentedTools.push(...names)
  }
  const uniqueDoc = [...new Set(documentedTools)].sort()
  assert.equal(documentedTools.length, uniqueDoc.length, 'docs/tools.md summary table must not list duplicate tools')
  const expected = [...CONFIGURABLE_TOOL_NAMES].sort()
  assert.deepEqual(uniqueDoc, expected)
})

test('docs/commands.md covers every apps/*.js plugin and references no removed app file', () => {
  const markdown = readFileSync(path.join(ROOT, 'docs/commands.md'), 'utf8')
  const appFiles = readdirSync(path.join(ROOT, 'apps'))
    .filter(name => name.endsWith('.js'))
    .sort()
  const appSet = new Set(appFiles)

  for (const match of markdown.matchAll(/apps\/([a-zA-Z0-9_-]+\.js)/g)) {
    const file = match[1]
    assert.ok(appSet.has(file), `docs/commands.md references missing plugin file apps/${file}`)
  }

  for (const key of Object.keys(CORE_COMMAND_APP_MARKERS)) {
    assert.ok(appSet.has(key), `CORE_COMMAND_APP_MARKERS references missing plugin file apps/${key}`)
  }

  for (const file of appFiles) {
    if (markdown.includes(`apps/${file}`)) continue
    const marker = CORE_COMMAND_APP_MARKERS[file]
    assert.ok(marker !== undefined, `apps/${file} is not documented by filename or marker mapping in docs/commands.md`)
    assert.ok(markdown.includes(marker), `docs/commands.md is missing canonical marker "${marker}" for apps/${file}`)
  }
})

test('docs/commands.md rule counts stay aligned and removed commands are absent from active entries', () => {
  const markdown = readFileSync(path.join(ROOT, 'docs/commands.md'), 'utf8')
  for (const relativePath of ['apps/management.js', 'apps/prompts.js']) {
    const actualCount = countPluginRules(relativePath)
    const escaped = relativePath.replace(/\./g, '\\.')
    const match = markdown.match(new RegExp(`\`${escaped}\`\\s*的\\s*(\\d+)\\s*条规则`))
    assert.ok(match, `docs/commands.md must declare rule count for ${relativePath}`)
    assert.equal(Number(match[1]), actualCount, `Rule count mismatch for ${relativePath}`)
  }

  const activeTableRows = markdown
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('|'))
  for (const removed of ['#url:', '#歌曲', '#suno']) {
    assert.equal(
      activeTableRows.some(row => row.includes(removed)),
      false,
      `docs/commands.md must not list removed command ${removed} in a table row`
    )
  }

  const helpJson = JSON.parse(readFileSync(path.join(ROOT, 'resources/help.json'), 'utf8'))
  const helpStrings = collectJsonStrings(helpJson)
  for (const removed of ['#suno', '#歌曲', '#url:', '#工具箱', '#chatgpt开启工具箱']) {
    assert.equal(
      helpStrings.some(text => text.includes(removed)),
      false,
      `resources/help.json must not advertise removed command ${removed}`
    )
  }
})
