import type { DryRunResult, Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { feishuRequest } from './client.js'
import { errorMessage, isPlainObject } from './util.js'

export type MessageType = 'text' | 'interactive'
export type MessageTestMode = 'skip' | 'send'

export interface MessageConfig {
  chat_id: string
  msg_type?: MessageType
  text?: string
  card?: unknown
  test_mode?: MessageTestMode
}

export interface MessageOutput {
  message_id: string
  msg_type: MessageType
  chat_id: string
}

interface BuiltMessage {
  msgType: MessageType
  content: string
}

/** Build the Feishu message content string for text or interactive cards. */
export function buildMessageContent(config: MessageConfig): BuiltMessage {
  const msgType: MessageType = config.msg_type ?? 'text'
  if (msgType !== 'text' && msgType !== 'interactive') {
    throw new Error(`不支持的 msg_type: ${String(config.msg_type)}（仅支持 text、interactive）`)
  }
  if (msgType === 'text') {
    if (typeof config.text !== 'string' || config.text.trim() === '') {
      throw new Error('text 消息的 text 不能为空')
    }
    return { msgType, content: JSON.stringify({ text: config.text }) }
  }
  let card: unknown = config.card
  if (typeof card === 'string') {
    if (card.trim() === '') throw new Error('interactive 消息的 card 不能为空')
    try {
      card = JSON.parse(card)
    } catch (error) {
      throw new Error(`interactive 消息的 card 不是合法 JSON: ${errorMessage(error)}`)
    }
  }
  if (!isPlainObject(card)) throw new Error('interactive 消息的 card 不能为空，且必须是对象或可解析为对象的 JSON 字符串')
  return { msgType, content: JSON.stringify(card) }
}

interface MessageRunContext {
  signal: AbortSignal
  logger: { info(message: string): void }
}

async function sendMessage(config: MessageConfig, built: BuiltMessage, ctx: MessageRunContext): Promise<MessageOutput> {
  const chatId = typeof config.chat_id === 'string' ? config.chat_id.trim() : ''
  if (chatId === '') throw new Error('feishu.message 需要非空的 chat_id')
  const response = await feishuRequest<{ data?: { message_id?: unknown } }>({
    apiName: '发送消息',
    method: 'POST',
    path: '/open-apis/im/v1/messages',
    query: { receive_id_type: 'chat_id' },
    body: { receive_id: chatId, msg_type: built.msgType, content: built.content },
    signal: ctx.signal,
  })
  const messageId = response?.data?.message_id
  if (typeof messageId !== 'string' || messageId === '') {
    throw new Error('飞书 API 发送消息 响应缺少 message_id')
  }
  return { message_id: messageId, msg_type: built.msgType, chat_id: chatId }
}

export const messageNode: NodeDefinition<MessageConfig, MessageOutput> = {
  code: 'feishu.message',
  category: CATEGORY,
  displayName: '发送飞书消息',
  description: '向飞书群聊发送文本消息或交互卡片；凭据取环境变量 EPS_FEISHU_APP_ID / EPS_FEISHU_APP_SECRET，测试通道默认只预览不发送',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputs: ['message_id', 'msg_type', 'chat_id'],
  sideEffects: true,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '发送飞书消息配置',
    required: ['chat_id'],
    properties: {
      chat_id: {
        type: 'string',
        minLength: 1,
        title: '群聊 ID',
        description: '飞书群聊的 chat_id（oc_ 开头），消息发送到该群聊',
        'x-help': '群聊 ID（oc_ 开头）；可在群设置或开放平台查看，或请管理员提供。',
        placeholder: 'oc_xxxxxxxx',
      },
      msg_type: {
        type: 'string',
        enum: ['text', 'interactive'],
        default: 'text',
        title: '消息类型',
        description: 'text（默认）文本消息；interactive 交互卡片消息（使用 card）',
        'x-help': 'text 发纯文本；interactive 发卡片，二选一并填对应内容。',
      },
      text: {
        type: 'string',
        default: '',
        title: '文本内容',
        description: 'msg_type=text 时的消息文本，不能为空白；msg_type=interactive 时忽略',
        'x-help': '消息正文，不能为空白；选卡片模式时不生效。',
      },
      card: {
        title: '交互卡片',
        description: 'msg_type=interactive 时的卡片对象，或可解析为 JSON 对象的字符串；不能为空',
        'x-help': '交互卡片 JSON（飞书卡片格式），不能为空；选卡片模式时必填。',
      },
      test_mode: {
        type: 'string',
        enum: ['skip', 'send'],
        default: 'skip',
        title: '测试通道模式',
        description: 'skip（默认）测试通道只返回预览，不发请求也不读取凭据；send 测试通道真实发送消息',
        'x-help': 'skip=只预览不发送；send=真实发送消息。',
      },
    },
  },
  docs: [
    '## 发送飞书消息（feishu.message）',
    '',
    '向指定飞书群聊发送文本消息或交互卡片。使用 Node.js 内置 `fetch` 直接调用飞书开放平台接口，不依赖第三方 SDK。',
    '',
    '### 凭据（环境变量）',
    '- `EPS_FEISHU_APP_ID`、`EPS_FEISHU_APP_SECRET`：飞书自建应用凭据，缺任一时执行报清晰错误。',
    '- `EPS_FEISHU_BASE_URL`：可选，默认 `https://open.feishu.cn`。',
    '- `tenant_access_token` 在进程内按应用缓存（有效期提前 60 秒刷新，最小 1 秒），不会写入日志或输出。',
    '',
    '### 配置',
    '- `chat_id`（必填）：群聊 `chat_id`（`oc_` 开头）。',
    '- `msg_type`：`text`（默认）或 `interactive`。',
    '- `text`：`text` 消息的文本，不能为空白。',
    '- `card`：`interactive` 消息的卡片对象，或可解析为 JSON 对象的字符串（不能为空）。',
    '- `test_mode`：`skip`（默认）或 `send`。',
    '',
    '### 输出',
    '`{ message_id, msg_type, chat_id }`；`message_id` 来自飞书响应 `data.message_id`。',
    '',
    '### 请求',
    '真实发送调用 `POST /open-apis/im/v1/messages?receive_id_type=chat_id`，body 为 `{ receive_id: chat_id, msg_type, content }`；`content` 为 JSON 字符串：文本消息是 `{"text":"..."}`，交互卡片是卡片对象序列化后的 JSON 字符串。',
    '',
    '### 测试通道',
    '- `test_mode=skip`（默认）：绝不发起网络请求、也不读取凭据，返回 `{ skipped: true, msg_type, content }` 预览。',
    '- `test_mode=send`：测试通道真实发送消息并返回真实输出（`ok: false` 判节点失败）。',
    '',
    '### 错误与限制',
    '- 凭据缺失、网络错误、超时、取消、非 2xx 响应或响应 `code != 0` 都会使节点失败；错误信息包含 API 名、code、msg、log_id，不包含 app secret 或 access token。',
    '- 仅支持按 `chat_id` 向群聊发送；不支持按用户/邮箱发送或回复消息。',
  ].join('\n'),
  validate(config, ctx) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => {
      issues.push({
        level: 'error',
        code: 'invalid-message-config',
        message,
        nodeKey: ctx.nodeKey,
        scope: 'node',
        ...(field ? { field } : {}),
      })
    }
    if (typeof config.chat_id !== 'string' || config.chat_id.trim() === '') push('chat_id 必须是非空字符串', 'chat_id')
    else if (!config.chat_id.includes('${') && !config.chat_id.trim().startsWith('oc_')) {
      issues.push({
        level: 'warning',
        code: 'chat-id-format',
        message: 'chat_id 通常以 oc_ 开头，请确认群聊 ID 是否正确',
        nodeKey: ctx.nodeKey,
        scope: 'node',
        field: 'chat_id',
      })
    }
    if (config.msg_type !== undefined && config.msg_type !== 'text' && config.msg_type !== 'interactive') {
      push(`不支持的 msg_type: ${String(config.msg_type)}（仅支持 text、interactive）`, 'msg_type')
    }
    if (config.test_mode !== undefined && config.test_mode !== 'skip' && config.test_mode !== 'send') {
      push(`不支持的 test_mode: ${String(config.test_mode)}（仅支持 skip、send）`, 'test_mode')
    }
    const msgType = config.msg_type ?? 'text'
    const cardIsTemplate = msgType === 'interactive' && typeof config.card === 'string' && config.card.includes('${')
    if (!cardIsTemplate) {
      try {
        buildMessageContent({ ...config, msg_type: msgType, chat_id: config.chat_id ?? '' })
      } catch (error) {
        const message = errorMessage(error)
        push(message, message.includes('card') ? 'card' : 'text')
      }
    }
    return issues
  },
  async dryRun(config, ctx): Promise<DryRunResult> {
    const logs: string[] = []
    const testMode: MessageTestMode = config.test_mode ?? 'skip'
    let built: BuiltMessage
    try {
      built = buildMessageContent(config)
    } catch (error) {
      const message = errorMessage(error)
      logs.push(`[dryRun] 配置无效: ${message}`)
      return { ok: false, message, logs }
    }
    if (testMode === 'skip') {
      const preview = { skipped: true, msg_type: built.msgType, content: built.content }
      logs.push(`[dryRun] test_mode=skip，跳过发送飞书消息（msg_type=${built.msgType}，chat_id=${config.chat_id}）`)
      ctx.logger.info(logs[0]!)
      return { ok: true, preview, output: preview, logs }
    }
    if (testMode !== 'send') {
      const message = `不支持的 test_mode: ${String(config.test_mode)}（仅支持 skip、send）`
      logs.push(`[dryRun] ${message}`)
      return { ok: false, message, logs }
    }
    logs.push(`[dryRun] test_mode=send，在测试通道真实发送飞书消息（msg_type=${built.msgType}，chat_id=${config.chat_id}）`)
    try {
      const output = await sendMessage(config, built, ctx)
      return { ok: true, output, preview: output, logs }
    } catch (error) {
      const message = errorMessage(error)
      logs.push(`[dryRun] 发送失败: ${message}`)
      return { ok: false, message, logs }
    }
  },
  async execute(input, ctx): Promise<MessageOutput> {
    const config = input.config ?? ({} as MessageConfig)
    const built = buildMessageContent(config)
    return await sendMessage(config, built, ctx)
  },
}
