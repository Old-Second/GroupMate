// Stays in .mjs per AGENTS.md because it compiles TypeScript before dist/ exists.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const testDistDir = path.join(root, '.test-dist')
const builtSrcDir = path.join(testDistDir, 'src')
const distDir = path.join(root, 'dist')
const tscPath = path.join(root, 'node_modules/typescript/bin/tsc')
const tsconfigTestPath = path.join(root, 'tsconfig.test.json')

const mode = process.argv[2] ?? '--all'
if (mode !== '--all' && mode !== '--unit' && mode !== '--ts') {
  process.stderr.write(`Unknown mode: ${mode}. Expected --all, --unit, or --ts.\n`)
  process.exit(1)
}

function collectFiles (dir, suffix, baseDir = dir) {
  if (!fs.existsSync(dir)) return []
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  const results = []
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath, suffix, baseDir))
    } else if (entry.isFile() && entry.name.endsWith(suffix)) {
      results.push(path.relative(baseDir, fullPath))
    }
  }
  return results
}

function collectDirectTestFiles (relativeDir) {
  const dir = path.join(root, relativeDir)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.js'))
    .map(entry => path.join(relativeDir, entry.name))
    .sort((a, b) => a.localeCompare(b))
}

function pruneEmptyDirs (dir, stopDir) {
  let current = dir
  while (current !== stopDir && current.startsWith(stopDir + path.sep)) {
    if (!fs.existsSync(current)) {
      current = path.dirname(current)
      continue
    }
    if (fs.readdirSync(current).length > 0) break
    fs.rmdirSync(current)
    current = path.dirname(current)
  }
}

function syncSrcToDist () {
  const generatedRelPaths = collectFiles(builtSrcDir, '.js')
  const generatedSet = new Set(generatedRelPaths)
  fs.mkdirSync(distDir, { recursive: true })
  const existingRelPaths = collectFiles(distDir, '')
  for (const relPath of existingRelPaths) {
    if (!generatedSet.has(relPath)) {
      const target = path.join(distDir, relPath)
      fs.rmSync(target, { force: true })
      pruneEmptyDirs(path.dirname(target), distDir)
    }
  }
  for (const relPath of generatedRelPaths) {
    const source = path.join(builtSrcDir, relPath)
    const target = path.join(distDir, relPath)
    const nextBytes = fs.readFileSync(source)
    if (fs.existsSync(target)) {
      const currentBytes = fs.readFileSync(target)
      if (currentBytes.equals(nextBytes)) continue
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, nextBytes)
  }
}

function runTestBatch (files) {
  if (files.length === 0) return 0
  const result = spawnSync(
    process.execPath,
    ['--test', '--test-concurrency=1', ...files],
    { stdio: 'inherit', cwd: root }
  )
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`)
    return 1
  }
  return result.status ?? 1
}

fs.rmSync(testDistDir, { recursive: true, force: true })
const compile = spawnSync(
  process.execPath,
  [tscPath, '-p', tsconfigTestPath],
  { stdio: 'inherit', cwd: root }
)
if (compile.error) {
  process.stderr.write(`${compile.error.message}\n`)
  process.exit(1)
}
if ((compile.status ?? 1) !== 0) {
  process.exit(compile.status ?? 1)
}

try {
  syncSrcToDist()
  const jsBatch = mode === '--all'
    ? [...collectDirectTestFiles('test/unit'), ...collectDirectTestFiles('test/characterization')]
    : mode === '--unit'
      ? collectDirectTestFiles('test/unit')
      : []
  const tsBatch = collectDirectTestFiles('.test-dist/test/unit')

  const jsStatus = runTestBatch(jsBatch)
  if (jsStatus !== 0) {
    process.exitCode = jsStatus
  } else {
    const tsStatus = runTestBatch(tsBatch)
    if (tsStatus !== 0) process.exitCode = tsStatus
  }
} finally {
  fs.rmSync(testDistDir, { recursive: true, force: true })
}
