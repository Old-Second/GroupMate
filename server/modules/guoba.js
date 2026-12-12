import { UserInfo } from './user_data.js'
import { safeGuobaRelayPath, safeGuobaRelayPayload, safeProxyQuery } from '../../dist/runtime/web-request-guards.js'

async function Guoba(fastify, options) {
    // 获取锅巴登陆链接
    fastify.post('/guobaLogin', async (request, reply) => {
        const token = request.cookies.token || request.body?.token || 'unknown'
        let user = UserInfo(token)
        if (user && user.autho == 'admin') {
            try {
                let { LoginService } = await import('../../../Guoba-Plugin/server/service/both/LoginService.js')
                const guobaLoginService = new LoginService()
                const guobaAPI = await guobaLoginService.setQuickLogin(user.user)
                reply.send({ guoba: guobaAPI })
            }
            catch {
                reply.send({ state: false, error: '锅巴登录不可用' })
            }
        } else {
            reply.send({ state: false, error: '用户权限不足' })
        }
        return reply
    })
    // 代理锅巴接口
    fastify.post('/guobaApi', async (request, reply) => {
        const body = request.body || {}
        const token = request.cookies.token || request.body?.token || 'unknown'
        let user = UserInfo(token)
        if (user?.autho === 'admin' && typeof body.guobaToken === 'string' && body.guobaToken) {
            // body.path 会被拼进出站 URL：先限定为面板实际调用的那几个锅巴端点，再单独
            // 编码查询参数，否则一个管理员会话就能经此中继改写其他插件的配置。
            const method = body.post ? 'POST' : 'GET'
            const proxyPath = safeGuobaRelayPath(body.path, method)
            if (!proxyPath) {
                reply.send({ state: false, error: '锅巴接口路径不在允许列表内' })
                return reply
            }
            // api/config/data 的 key 决定读写哪个插件的配置段，锅巴会整段返回（含凭据）。
            if (!safeGuobaRelayPayload(proxyPath, body.data)) {
                reply.send({ state: false, error: '锅巴接口参数不在允许列表内' })
                return reply
            }
            try {
                let { getAllWebAddress } = await import('../../../Guoba-Plugin/utils/common.js')
                const { local } = await getAllWebAddress()
                if (local.length > 0) {
                    const guobaOptions = {
                        method,
                        redirect: 'error',
                        signal: AbortSignal.timeout(10000),
                        headers: {
                            'Content-Type': 'application/json',
                            'Guoba-Access-Token': body.guobaToken
                        }
                    }
                    let requestPath = proxyPath
                    if (body.data) {
                        if (body.post) {
                            guobaOptions.body = JSON.stringify(body.data)
                        } else {
                            const query = safeProxyQuery(body.data)
                            if (query === null) {
                                reply.send({ state: false, error: '锅巴接口参数不合法' })
                                return reply
                            }
                            if (query !== '') {
                                requestPath += (requestPath.includes('?') ? '&' : '?') + query
                            }
                        }
                    }
                    const response = await fetch(`${local[0]}/${requestPath}`, guobaOptions)
                    // 旧实现只在 2xx 时回包，锅巴返回其他状态码时这个请求不会有任何响应。
                    if (!response.ok) {
                        reply.send({ state: false, error: '锅巴接口异常' })
                        return reply
                    }
                    const json = await response.json()
                    reply.send(json)
                } else {
                    reply.send({ state: false, error: '锅巴接口异常' })
                }
            }
            catch {
                reply.send({ state: false, error: '锅巴接口异常' })
            }
        } else {
            reply.send({ state: false, error: '用户权限不足' })
        }
        return reply
    })
}

export default Guoba
