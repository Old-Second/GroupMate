import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

test('legacy Fastify server, render route, and static assets remain permanently retired', async () => {
  const root = process.cwd()
  for (const retired of ['server/index.js', 'server/modules/groupmate_reply_route.js', 'server/static']) {
    let error: NodeJS.ErrnoException | undefined
    try {
      await access(join(root, retired))
    } catch (caught) {
      error = caught as NodeJS.ErrnoException
    }
    assert.equal(error?.code, 'ENOENT', `${retired} must remain retired`)
  }
})
