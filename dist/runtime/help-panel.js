export function buildHelpPanelData(toggleMode) {
    const mode = toggleMode === 'prefix' ? 'prefix' : 'at';
    return Object.freeze([
        Object.freeze({
            group: '聊天',
            list: Object.freeze([
                Object.freeze({
                    icon: 'chat',
                    title: mode === 'at' ? '@我+聊天内容' : '#chat+聊天内容',
                    desc: '使用 OpenAI-compatible API 与 GroupMate 聊天'
                }),
                Object.freeze({
                    icon: 'chat',
                    title: '#chat1+聊天内容',
                    desc: '显式使用当前 OpenAI-compatible API'
                }),
                Object.freeze({
                    icon: 'chat-private',
                    title: '私聊与我对话',
                    desc: '开启私聊后可直接聊天'
                }),
                Object.freeze({
                    icon: 'destroy',
                    title: '#(结束|新开|摧毁|毁灭|完结)对话',
                    desc: '结束当前会话'
                })
            ])
        }),
        Object.freeze({
            group: '回复',
            list: Object.freeze([
                Object.freeze({
                    icon: 'picture',
                    title: '#chatgpt图片模式',
                    desc: '使用图片呈现回复'
                }),
                Object.freeze({
                    icon: 'text',
                    title: '#chatgpt文本模式',
                    desc: '使用文本呈现回复'
                }),
                Object.freeze({
                    icon: 'sound',
                    title: '#chatgpt语音模式',
                    desc: '使用语音呈现回复'
                }),
                Object.freeze({
                    icon: 'game',
                    title: '#chatgpt设置语音角色',
                    desc: '设置当前语音角色'
                }),
                Object.freeze({
                    icon: 'smiley-wink',
                    title: '#对话偏好 称呼/语气/详略',
                    desc: '设置回复本人时的称呼、语气和详略'
                })
            ])
        }),
        Object.freeze({
            group: '记忆',
            list: Object.freeze([
                Object.freeze({
                    icon: 'list',
                    title: '#群记忆 状态 / 档案 / 列表',
                    desc: '默认自动采集与夜间归纳本群概况、热梗与成员画像，无需手动添加（管理员可关闭/遗忘）'
                }),
                Object.freeze({
                    icon: 'list',
                    title: '#长期记忆 状态 / 档案 / 关闭',
                    desc: '群聊与私聊自动归纳个人画像，无需手动添加；可随时查看、关闭或删除全部'
                }),
                Object.freeze({
                    icon: 'eye',
                    title: '#群文化 状态 / 列表',
                    desc: '查看本群自动沉淀的文化/梗与开关状态（也兼容手动提议与管理员审核）'
                })
            ])
        }),
        Object.freeze({
            group: '表情',
            list: Object.freeze([
                Object.freeze({
                    icon: 'smiley-wink',
                    title: '#群表情 状态 / 开启 / 关闭',
                    desc: '自动收集群内高频表情并视觉打标入池，无需手动添加（管理员/主人可开关）'
                }),
                Object.freeze({
                    icon: 'destroy',
                    title: '#群表情 删除 <编号> / 清空',
                    desc: '停用单张表情或清空本群关联记录（主人支持全局管理与立即打标）'
                }),
                Object.freeze({
                    icon: 'list',
                    title: '#群聊日报 [今天|昨天|YYYY-MM-DD]',
                    desc: '生成本群每日活跃统计与 AI 话题总结卡片（支持 开启/关闭/状态）'
                }),
                Object.freeze({
                    icon: 'eye',
                    title: '谁艾特我 / 清除艾特数据',
                    desc: '查看最近 7 天在群里谁 @ 了你（管理员可清除全部艾特数据）'
                })
            ])
        }),
        Object.freeze({
            group: '管理',
            list: Object.freeze([
                Object.freeze({
                    icon: 'blue',
                    title: '#chatgpt(本群)?(群xxx)?闭嘴(x秒/分钟/小时)',
                    desc: '暂停全局、当前群或指定群回复'
                }),
                Object.freeze({
                    icon: 'eye',
                    title: '#chatgpt(本群)?(群xxx)?(张嘴|开口|说话|上班)',
                    desc: '恢复回复'
                }),
                Object.freeze({
                    icon: 'confirm',
                    title: '#chatgpt开启/关闭问题确认',
                    desc: '设置收到消息后的确认提示'
                }),
                Object.freeze({
                    icon: 'list',
                    title: '#(关闭|打开)群聊上下文',
                    desc: '设置是否读取近期群聊'
                }),
                Object.freeze({
                    icon: 'switch',
                    title: '#chatgpt(允许|禁止|打开|关闭|同意)私聊',
                    desc: '设置私聊通道'
                }),
                Object.freeze({
                    icon: 'confirm',
                    title: '确认 / 拒绝',
                    desc: '批准或拒绝机器人请求的一次性工具操作'
                })
            ])
        }),
        Object.freeze({
            group: '配置',
            list: Object.freeze([
                Object.freeze({
                    icon: 'key',
                    title: '#chatgpt设置APIKey',
                    desc: '设置 OpenAI-compatible API Key'
                }),
                Object.freeze({
                    icon: 'key',
                    title: '#chatgpt设置API模型',
                    desc: '设置模型'
                }),
                Object.freeze({
                    icon: 'key',
                    title: '#chatgpt设置API反代',
                    desc: '设置 API Base URL'
                }),
                Object.freeze({
                    icon: 'token',
                    title: '#chatgpt查看当前配置',
                    desc: '查看当前模型、流式输出和隐藏工具'
                }),
                Object.freeze({
                    icon: 'eat',
                    title: '#chatgpt设置API设定',
                    desc: '设置系统设定'
                })
            ])
        }),
        Object.freeze({
            group: '设定',
            list: Object.freeze([
                Object.freeze({
                    icon: 'smiley-wink',
                    title: '#chatgpt设定列表',
                    desc: '查看所有设定'
                }),
                Object.freeze({
                    icon: 'eat',
                    title: '#chatgpt查看设定【设定名】',
                    desc: '查看指定设定'
                }),
                Object.freeze({
                    icon: 'coin',
                    title: '#chatgpt添加设定',
                    desc: '添加或覆盖设定'
                }),
                Object.freeze({
                    icon: 'switch',
                    title: '#chatgpt使用设定【设定名】',
                    desc: '应用到 OpenAI-compatible API'
                })
            ])
        }),
        Object.freeze({
            group: '诊断',
            list: Object.freeze([
                Object.freeze({
                    icon: 'eye',
                    title: '#GroupMate状态',
                    desc: '仅主人：版本、并发、内存与累计摘要'
                }),
                Object.freeze({
                    icon: 'list',
                    title: '#GroupMate指标',
                    desc: '仅主人：全部计数与耗时分位'
                }),
                Object.freeze({
                    icon: 'token',
                    title: '#GroupMate用量',
                    desc: '仅主人：按天按群按人的 Token 与费用'
                }),
                Object.freeze({
                    icon: 'queue',
                    title: '#GroupMate诊断【runRef】',
                    desc: '仅主人：回放脱敏运行轨迹'
                })
            ])
        })
    ]);
}
