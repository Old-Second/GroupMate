import fastify from 'fastify'

import { Config } from '../utils/config.js'
import groupMateReplyRoute from './modules/groupmate_reply_route.js'

/**
 * Minimal remote picture-rendering server.
 *
 * The legacy Fastify admin panel, user session registry, Guoba relay, prompt
 * proxy, and WebSocket message bridge have been permanently retired in favor
 * of native Guoba configuration. Only the bounded GroupMate remote picture
 * rendering routes (`/groupmate/reply/v1` and `/groupmate/reply/v1/:token`)
 * remain.
 */
export async function createServer () {
  const server = fastify({
    logger: Boolean(Config.debug)
  })
  await server.register(groupMateReplyRoute)
  globalThis.chatgpt = globalThis.chatgpt || {}
  globalThis.chatgpt.server = server
  return server
}

export async function runServer () {
  globalThis.chatgpt = globalThis.chatgpt || {}
  let server = globalThis.chatgpt.server
  if (!server) {
    server = await createServer()
  }
  await server.listen({
    port: Config.serverPort || 3321,
    host: '::'
  })
  return server
}

export async function stopServer () {
  const server = globalThis.chatgpt?.server
  if (server) {
    await server.close()
    globalThis.chatgpt.server = undefined
  }
}
