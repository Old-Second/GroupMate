import { UserInfo } from './user_data.js'
import fs from 'fs'
import { resolvePluginPath } from '../../dist/runtime/plugin-context.js'
import { safeProxyPath } from '../../dist/runtime/web-request-guards.js'

const pagePath = resolvePluginPath('server', 'static', 'page.html')
const indexPath = resolvePluginPath('server', 'static', 'index.html')

async function routes(fastify, options) {
    fastify.get('/page/*', async (request, reply) => {
        const stream = fs.createReadStream(pagePath)
        reply.type('text/html').send(stream)
        return reply
    })
    fastify.get('/version', async (request, reply) => {
        const stream = fs.createReadStream(pagePath)
        reply.type('text/html').send(stream)
        return reply
    })
    fastify.get('/auth/*', async (request, reply) => {
        const stream = fs.createReadStream(pagePath)
        reply.type('text/html').send(stream)
        return reply
    })
    fastify.get('/admin*', async (request, reply) => {
        const token = request.cookies.token || request.body?.token || 'unknown'
        const user = UserInfo(token)
        // 旧实现重定向后没有 return，仍会继续向已发送的响应写页面。
        if (!user) {
            return reply.redirect(301, '/auth/login')
        }
        const stream = fs.createReadStream(pagePath)
        reply.type('text/html').send(stream)
        return reply
    })
    fastify.get('/admin/dashboard', async (request, reply) => {
        const token = request.cookies.token || request.body?.token || 'unknown'
        const user = UserInfo(token)
        if (!user) {
            return reply.redirect(301, '/auth/login')
        }
        if (user.autho === 'admin') {
            return reply.redirect(301, '/admin/settings')
        }
        const stream = fs.createReadStream(pagePath)
        reply.type('text/html').send(stream)
        return reply
    })
    fastify.get('/admin/settings', async (request, reply) => {
        const token = request.cookies.token || request.body?.token || 'unknown'
        const user = UserInfo(token)
        if (!user || user.autho != 'admin') {
            return reply.redirect(301, '/admin/')
        }
        const stream = fs.createReadStream(pagePath)
        reply.type('text/html').send(stream)
        return reply
    })
    fastify.get('/prompt/*', async (request, reply) => {
        // 这是一个出站转发入口：旧实现无需登录即可让本机对第三方域名发起请求并原样回传。
        if (!UserInfo(request.cookies.token || request.body?.token)) {
            return reply.code(401).send({ state: false, error: '未登录' })
        }
        const { raw } = request
        const newPath = raw.url.replace(/^\/prompt/, '')
        // 复用与锅巴转发相同的路径约束：必须是本机拼出的受约束相对路径，
        // 不允许 `..`、反斜杠、空白、scheme 或 authority。
        const rest = newPath.startsWith('/') ? newPath.slice(1) : null
        if (rest === null || (rest !== '' && safeProxyPath(rest) === null)) {
            return reply.code(400).send({ state: false, error: 'bad request' })
        }
        const response = await fetch(`https://chatgpt.roki.best/${rest}`,
        {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
          headers: {
            'FROM-CHATGPT': 'ikechan8370'
          }
        })
        if (response.ok) {
          const data = await response.json()
          reply.send(data)
        } else reply.code(500).send(new Error('Api Server Error'))
    })
    fastify.setNotFoundHandler((request, reply) => {
        if (request.method == 'GET') {
            const stream = fs.createReadStream(indexPath)
            reply.type('text/html').send(stream)
        } else {
            reply.code(404).send(new Error('Not Found'))
        }
    })
}

export default routes
