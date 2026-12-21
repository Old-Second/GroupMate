import { processInlineThinking } from '../../dist/runtime/runtime-presentation-hooks.js'
import { AbstractPostProcessor } from './BasicProcessor.js'

// BasicProcessor 仅扫描当前目录的 .js 文件。这里保留宿主入口，标签解析由 TypeScript 呈现层负责。
export class ReasonerProcessor extends AbstractPostProcessor {
  constructor () {
    super()
    this.name = 'ReasonerPostProcessor'
    this.type = 'post'
  }

  /**
   *
   * @param {{
   *   text: string,
   *   thinking_text?: string
   * }} input
   * @returns {Promise<{
   *   text: string,
   *   thinking_text?: string
   * }>}
   */
  async processInner (input) {
    logger.debug('Running into ReasonerPostProcessor')
    return processInlineThinking(input)
  }
}
