import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearTokenCache } from '../src/client.js'
import { clearFeishuEnv, installFetchStub, makeHost, setFeishuEnv, type StubCall } from './helpers.js'

const CHAT = 'oc_chat_1'

beforeEach(() => {
  setFeishuEnv()
})

afterEach(() => {
  clearFeishuEnv()
  clearTokenCache()
})

describe('feishu.message', () => {
  it('test_mode=skip (default) previews without network or credentials', async () => {
    delete process.env.EPS_FEISHU_APP_ID
    delete process.env.EPS_FEISHU_APP_SECRET
    let requested = false
    installFetchStub(() => {
      requested = true
      return { status: 500, body: { code: 500, msg: 'should not be called' } }
    })
    const host = await makeHost()
    const text = await host.runNode('feishu.message', { chat_id: CHAT, text: 'hello' })
    expect(text.status).toBe('success')
    expect(text.output).toEqual({ skipped: true, msg_type: 'text', content: '{"text":"hello"}' })
    expect(requested).toBe(false)

    const card = { header: { title: { tag: 'plain_text', content: 'Hi' } } }
    const interactive = await host.runNode('feishu.message', { chat_id: CHAT, msg_type: 'interactive', card })
    expect(interactive.status).toBe('success')
    expect(interactive.output).toEqual({ skipped: true, msg_type: 'interactive', content: JSON.stringify(card) })
    expect(requested).toBe(false)
    await host.dispose()
  })

  it('sends a text message with the documented request and token authorization', async () => {
    const stub = installFetchStub((call) => {
      if (call.path === '/open-apis/im/v1/messages') {
        return { status: 200, body: { code: 0, msg: 'ok', data: { message_id: 'om_1' } } }
      }
      return { status: 404, body: { code: 404, msg: 'unexpected' } }
    })
    const host = await makeHost()
    const result = await host.runNode('feishu.message', { chat_id: CHAT, text: 'hello world' }, { mode: 'real' })
    expect(result.status).toBe('success')
    expect(result.output).toEqual({ message_id: 'om_1', msg_type: 'text', chat_id: CHAT })
    expect(stub.calls).toHaveLength(2)
    const [tokenCall, messageCall] = stub.calls as [StubCall, StubCall]
    expect(tokenCall.path).toBe('/open-apis/auth/v3/tenant_access_token/internal')
    expect(tokenCall.method).toBe('POST')
    expect(tokenCall.body).toEqual({ app_id: 'cli_test_app', app_secret: 'test_secret_value' })
    expect(messageCall.path).toBe('/open-apis/im/v1/messages')
    expect(messageCall.method).toBe('POST')
    expect(messageCall.searchParams.get('receive_id_type')).toBe('chat_id')
    expect(messageCall.headers.authorization).toBe('Bearer t-tenant-1')
    expect(messageCall.body).toEqual({
      receive_id: CHAT,
      msg_type: 'text',
      content: JSON.stringify({ text: 'hello world' }),
    })
    await host.dispose()
  })

  it('caches tenant_access_token per app and clearTokenCache resets it', async () => {
    let messageCount = 0
    const stub = installFetchStub((call) => {
      messageCount += 1
      return { status: 200, body: { code: 0, msg: 'ok', data: { message_id: `om_${messageCount}` } } }
    })
    const host = await makeHost()
    const first = await host.runNode('feishu.message', { chat_id: CHAT, text: 'one' }, { mode: 'real' })
    const second = await host.runNode('feishu.message', { chat_id: CHAT, text: 'two' }, { mode: 'real' })
    expect(first.output).toMatchObject({ message_id: 'om_1' })
    expect(second.output).toMatchObject({ message_id: 'om_2' })
    expect(stub.tokenCalls()).toHaveLength(1)
    expect(stub.apiCalls()).toHaveLength(2)

    clearTokenCache()
    const third = await host.runNode('feishu.message', { chat_id: CHAT, text: 'three' }, { mode: 'real' })
    expect(third.output).toMatchObject({ message_id: 'om_3' })
    expect(stub.tokenCalls()).toHaveLength(2)
    await host.dispose()
  })

  it('sends interactive cards (object or JSON string) and honors test_mode=send in the test channel', async () => {
    const card = { config: { wide_screen_mode: true }, elements: [{ tag: 'markdown', content: '**hi**' }] }
    const stub = installFetchStub(() => ({ status: 200, body: { code: 0, msg: 'ok', data: { message_id: 'om_card' } } }))
    const host = await makeHost()
    const fromObject = await host.runNode(
      'feishu.message',
      { chat_id: CHAT, msg_type: 'interactive', card, test_mode: 'send' },
      { mode: 'test' },
    )
    expect(fromObject.status).toBe('success')
    expect(fromObject.output).toEqual({ message_id: 'om_card', msg_type: 'interactive', chat_id: CHAT })
    const body = stub.apiCalls()[0]!.body
    expect(body).toEqual({ receive_id: CHAT, msg_type: 'interactive', content: JSON.stringify(card) })

    const fromString = await host.runNode(
      'feishu.message',
      { chat_id: CHAT, msg_type: 'interactive', card: JSON.stringify(card) },
      { mode: 'real' },
    )
    expect(fromString.status).toBe('success')
    expect(stub.apiCalls()[1]!.body).toEqual({ receive_id: CHAT, msg_type: 'interactive', content: JSON.stringify(card) })
    await host.dispose()
  })

  it('uses EPS_FEISHU_BASE_URL when configured', async () => {
    process.env.EPS_FEISHU_BASE_URL = 'https://open.example.test/'
    clearTokenCache()
    const stub = installFetchStub(() => ({ status: 200, body: { code: 0, msg: 'ok', data: { message_id: 'om_base' } } }))
    const host = await makeHost()
    const result = await host.runNode('feishu.message', { chat_id: CHAT, text: 'base url' }, { mode: 'real' })
    expect(result.status).toBe('success')
    expect(stub.calls.every((call) => call.url.startsWith('https://open.example.test/open-apis/'))).toBe(true)
    await host.dispose()
  })

  it('validates text/card configuration and reports readable issues', async () => {
    const host = await makeHost()
    const emptyText = await host.validateNode('feishu.message', { chat_id: CHAT, msg_type: 'text', text: '   ' })
    expect(emptyText[0]?.message).toContain('text 不能为空')
    const missingCard = await host.validateNode('feishu.message', { chat_id: CHAT, msg_type: 'interactive' })
    expect(missingCard[0]?.message).toContain('card')
    const badCardJson = await host.validateNode('feishu.message', { chat_id: CHAT, msg_type: 'interactive', card: '{bad' })
    expect(badCardJson[0]?.message).toContain('JSON')
    const arrayCard = await host.validateNode('feishu.message', { chat_id: CHAT, msg_type: 'interactive', card: [1, 2] })
    expect(arrayCard.length).toBeGreaterThan(0)
    expect(await host.validateNode('feishu.message', { chat_id: CHAT, msg_type: 'text', text: 'ok' })).toEqual([])
    expect(await host.validateNode('feishu.message', { chat_id: CHAT, msg_type: 'interactive', card: { a: 1 } })).toEqual([])
    const warned = await host.validateNode('feishu.message', { chat_id: 'group_name', msg_type: 'text', text: 'ok' })
    expect(warned.map((item) => item.code)).toContain('chat-id-format')
    expect(warned.every((item) => item.level === 'warning')).toBe(true)
    expect(
      await host.validateNode(
        'feishu.message',
        { chat_id: '${params.chat}', msg_type: 'text', text: 'ok' },
        { params: { chat: 'oc_templated' } },
      ),
    ).toEqual([])
    const missingSchema = await host.runNode('feishu.message', { text: 'no chat' })
    expect(missingSchema.status).toBe('failed')
    const unknown = await host.runNode('feishu.message', { chat_id: CHAT, text: 'x', lark_app: 'legacy' })
    expect(unknown.status).toBe('failed')
    expect(unknown.error).toContain('not an allowed property')
    // Invalid dryRun payloads fail as ok:false.
    const invalidDryRun = await host.runNode('feishu.message', { chat_id: CHAT, msg_type: 'interactive', card: '' })
    expect(invalidDryRun.status).toBe('failed')
    expect(invalidDryRun.dryRun?.ok).toBe(false)
    await host.dispose()
  })

  it('reports missing credentials clearly (real send and test_mode=send)', async () => {
    delete process.env.EPS_FEISHU_APP_SECRET
    installFetchStub(() => ({ status: 500, body: { code: 500, msg: 'should not be called' } }))
    const host = await makeHost()
    const real = await host.runNode('feishu.message', { chat_id: CHAT, text: 'hi' }, { mode: 'real' })
    expect(real.status).toBe('failed')
    expect(real.error).toContain('缺少飞书应用凭据')
    expect(real.error).toContain('EPS_FEISHU_APP_ID')
    expect(real.error).toContain('EPS_FEISHU_APP_SECRET')
    const sendTest = await host.runNode('feishu.message', { chat_id: CHAT, text: 'hi', test_mode: 'send' }, { mode: 'test' })
    expect(sendTest.status).toBe('failed')
    expect(sendTest.dryRun?.ok).toBe(false)
    expect(sendTest.error).toContain('缺少飞书应用凭据')
    await host.dispose()
  })

  it('maps API error envelopes / HTTP failures with code, msg, log_id and never leaks secrets or tokens', async () => {
    let mode: 'api' | 'http' = 'api'
    installFetchStub(() => {
      if (mode === 'api') {
        return { status: 200, body: { code: 230001, msg: 'invalid receive_id', log_id: 'log-abc' } }
      }
      return { status: 500, body: { code: 500, msg: 'server exploded', log_id: 'log-http' } }
    })
    const host = await makeHost()
    const apiFailure = await host.runNode('feishu.message', { chat_id: CHAT, text: 'hi' }, { mode: 'real' })
    expect(apiFailure.status).toBe('failed')
    expect(apiFailure.error).toContain('发送消息')
    expect(apiFailure.error).toContain('230001')
    expect(apiFailure.error).toContain('invalid receive_id')
    expect(apiFailure.error).toContain('log-abc')
    expect(apiFailure.error).not.toContain('test_secret_value')
    expect(apiFailure.error).not.toContain('t-tenant-1')

    mode = 'http'
    const httpFailure = await host.runNode('feishu.message', { chat_id: CHAT, text: 'hi' }, { mode: 'real' })
    expect(httpFailure.status).toBe('failed')
    expect(httpFailure.error).toContain('HTTP 500')
    expect(httpFailure.error).toContain('server exploded')
    expect(httpFailure.error).toContain('log-http')
    await host.dispose()
  })

  it('reports token acquisition failures clearly', async () => {
    installFetchStub(() => ({ status: 200, body: { code: 0, msg: 'ok', data: {} } }), {
      tokenResponse: { status: 200, body: { code: 10003, msg: 'invalid app_secret', log_id: 'log-token' } },
    })
    const host = await makeHost()
    const result = await host.runNode('feishu.message', { chat_id: CHAT, text: 'hi' }, { mode: 'real' })
    expect(result.status).toBe('failed')
    expect(result.error).toContain('tenant_access_token')
    expect(result.error).toContain('10003')
    expect(result.error).toContain('invalid app_secret')
    expect(result.error).toContain('log-token')
    expect(result.error).not.toContain('test_secret_value')
    await host.dispose()
  })

  it('allows ${...} template placeholders in message config during validation while rejecting literal invalid JSON cards', async () => {
    const host = await makeHost()
    const definition = host.definitions.get('feishu.message')!
    const ctx = { nodeKey: 'notify', typeCode: 'feishu.message', params: {} }
    // Raw template config as seen by Graph.validate before runner interpolation.
    expect(await definition.validate!({ chat_id: '${chat_id}', msg_type: 'interactive', card: '${push.data.card}' }, ctx)).toEqual([])
    expect(await definition.validate!({ chat_id: '${chat_id}', msg_type: 'text', text: '${text}' }, ctx)).toEqual([])
    expect(
      await definition.validate!(
        { chat_id: CHAT, msg_type: 'interactive', card: '{"header":{"title":{"tag":"plain_text","content":"日报 ${date}"}}}' },
        ctx,
      ),
    ).toEqual([])
    const invalidJson = await definition.validate!({ chat_id: CHAT, msg_type: 'interactive', card: '{"broken":' }, ctx)
    expect(invalidJson.some((item) => item.code === 'invalid-message-config' && item.field === 'card')).toBe(true)
    const emptyCard = await definition.validate!({ chat_id: CHAT, msg_type: 'interactive', card: '   ' }, ctx)
    expect(emptyCard.some((item) => item.field === 'card')).toBe(true)
    const emptyText = await definition.validate!({ chat_id: CHAT, msg_type: 'text', text: '  ' }, ctx)
    expect(emptyText.some((item) => item.field === 'text')).toBe(true)
    await host.dispose()
  })

  it('resolves template card/chat_id placeholders at runtime and sends the interpolated interactive card', async () => {
    const card = { header: { title: { tag: 'plain_text', content: 'Hi' } }, elements: [] }
    const stub = installFetchStub(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { message_id: 'om_template' } },
    }))
    const host = await makeHost()
    const result = await host.runNode(
      'feishu.message',
      { chat_id: '${chat_id}', msg_type: 'interactive', card: '${push.data.card}' },
      {
        mode: 'real',
        upstream: { chat_id: 'oc_templated_chat', push: { data: { card } } },
      },
    )
    expect(result.status).toBe('success')
    expect(result.output).toEqual({ message_id: 'om_template', msg_type: 'interactive', chat_id: 'oc_templated_chat' })
    expect(stub.apiCalls()[0]!.body).toEqual({
      receive_id: 'oc_templated_chat',
      msg_type: 'interactive',
      content: JSON.stringify(card),
    })

    // Embedded template inside a JSON card string: runner interpolation happens before JSON parse.
    const embedded = await host.runNode(
      'feishu.message',
      {
        chat_id: CHAT,
        msg_type: 'interactive',
        card: '{"header":{"title":{"tag":"plain_text","content":"日报 ${date}"}}}',
      },
      { mode: 'real', params: { date: '2026-12-22' } },
    )
    expect(embedded.status).toBe('success')
    expect(stub.apiCalls()[1]!.body).toEqual({
      receive_id: CHAT,
      msg_type: 'interactive',
      content: JSON.stringify({ header: { title: { tag: 'plain_text', content: '日报 2026-12-22' } } }),
    })
    await host.dispose()
  })
})
