import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

const root = process.cwd()

test('development and the first CI job target Node 26 LTS alongside both compatibility jobs', async () => {
  const version = (await readFile(path.join(root, '.nvmrc'), 'utf8')).trim()
  assert.match(version, /^26\.\d+\.\d+$/)
  const workflow = await readFile(path.join(root, '.github/workflows/ci.yml'), 'utf8')
  const matrix = workflow.match(/^\s*node:\s*\[([^\]]+)\]\s*$/m)?.[1]?.split(',').map(value => value.trim())
  assert.deepEqual(matrix, [version, '24', '22.23.1'])
})

test('package retains the minimum supported Node runtime and its type baseline', async () => {
  const packageJson = JSON.parse(
    await readFile(path.join(root, 'package.json'), 'utf8')
  ) as {
    engines?: { node?: string }
    devDependencies?: Record<string, string>
  }

  assert.equal(packageJson.engines?.node, '>=22.23.1')
  assert.equal(packageJson.devDependencies?.['@types/node'], '22.14.0')
})

test('pnpm lockfile pins the same Node type baseline', async () => {
  const lockfile = await readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8')

  assert.match(lockfile, /'@types\/node':\n\s+specifier: 22\.14\.0\n\s+version: 22\.14\.0/)
  assert.match(lockfile, /^  '@types\/node@22\.14\.0':$/m)
  assert.doesNotMatch(lockfile, /@types\/node@18\.19\.130/)
})

test('the declared runtime baseline exposes node:sqlite with FTS5 search', () => {
  const database = new DatabaseSync(':memory:')
  try {
    database.exec('CREATE VIRTUAL TABLE probe USING fts5(value)')
    database.prepare('INSERT INTO probe(value) VALUES (?)').run('ready')
    const row = database.prepare('SELECT rowid, value FROM probe WHERE probe MATCH ?').get('ready')
    assert.equal(row?.rowid, 1)
    assert.equal(row?.value, 'ready')
  } finally {
    database.close()
  }
})
