import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BASE_URL, FeishuApiError, clearTokenCache, feishuRequest, getTenantToken, readFeishuCredentials } from '../src/client.js'
import { clearFeishuEnv, installFetchStub, setFeishuEnv, type StubCall } from './helpers.js'
import { isBaseDeletedError } from './live-helpers.js'

beforeEach(() => {
  setFeishuEnv()
})

afterEach(() => {
  clearFeishuEnv()
  clearTokenCache()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('feishu client', () => {
  it('reads credentials from generic environment variables and validates base URL', () => {
    expect(readFeishuCredentials()).toEqual({
      appId: 'cli_test_app',
      appSecret: 'test_secret_value',
      baseUrl: DEFAULT_BASE_URL,
    })
    process.env.EPS_FEISHU_BASE_URL = 'https://open.example.test///'
    expect(readFeishuCredentials().baseUrl).toBe('https://open.example.test')
    process.env.EPS_FEISHU_BASE_URL = 'ftp://invalid'
    expect(() => readFeishuCredentials()).toThrow(/EPS_FEISHU_BASE_URL/)
    delete process.env.EPS_FEISHU_BASE_URL
    delete process.env.EPS_FEISHU_APP_ID
    expect(() => readFeishuCredentials()).toThrow(/缺少飞书应用凭据/)
  })

  it('times out requests with a clear API-labelled error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }),
    )
    await expect(
      feishuRequest({ apiName: '慢接口', path: '/open-apis/slow', timeoutMs: 25, auth: false, idempotent: false }),
    ).rejects.toThrow(/飞书 API 慢接口 请求超时/)
  })

  it('honors an already-aborted ctx signal as cancellation before any request', async () => {
    const stub = installFetchStub(() => ({ status: 200, body: { code: 0, msg: 'ok', data: {} } }))
    const controller = new AbortController()
    controller.abort()
    await expect(
      feishuRequest({ apiName: '取消接口', path: '/open-apis/cancel', signal: controller.signal }),
    ).rejects.toThrow(/飞书 API 取消接口 请求已取消/)
    expect(stub.calls).toHaveLength(0)
  })

  it('caches tokens per app and refreshes when expired (expire-60s, min 1s)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const stub = installFetchStub(() => ({ status: 200, body: { code: 0, msg: 'ok', data: {} } }), {
      tokenResponse: { status: 200, body: { code: 0, msg: 'ok', tenant_access_token: 't-short', expire: 60 } },
    })
    const first = await getTenantToken()
    const second = await getTenantToken()
    expect(first).toBe('t-short')
    expect(second).toBe('t-short')
    expect(stub.tokenCalls()).toHaveLength(1)
    // expire-60 = 0s → clamped to the 1s minimum; after 1.1s a new token is fetched.
    vi.advanceTimersByTime(1100)
    await getTenantToken()
    expect(stub.tokenCalls()).toHaveLength(2)
  })

  it('treats non-2xx responses and non-JSON bodies as API errors without leaking headers', async () => {
    const stub = installFetchStub((call) => {
      if (call.path === '/open-apis/non-json') return { status: 200, body: '<html>oops</html>' }
      return { status: 429, body: { code: 99991400, msg: 'rate limited', log_id: 'log-rate' }, headers: { 'x-tt-logid': 'header-log', 'retry-after': '0' } }
    })
    await expect(feishuRequest({ apiName: '非 JSON', path: '/open-apis/non-json' })).rejects.toThrow(/响应不是合法 JSON/)
    const error = await feishuRequest({ apiName: '限流接口', path: '/open-apis/rate' }).catch((reason: Error) => reason)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('HTTP 429')
    expect((error as Error).message).toContain('99991400')
    expect((error as Error).message).toContain('rate limited')
    expect((error as Error).message).toContain('log-rate')
    expect((error as Error).message).not.toContain('t-short')
    expect((error as Error).message).not.toContain('test_secret_value')
    expect(stub.tokenCalls().length).toBeGreaterThanOrEqual(1)
  })

  it('uses header x-tt-logid when the error body has no log_id', async () => {
    installFetchStub(() => ({
      status: 503,
      body: { code: 503, msg: 'unavailable' },
      headers: { 'x-tt-logid': 'log-header-only', 'retry-after': '0' },
    }))
    const error = await feishuRequest({ apiName: '不可用', path: '/open-apis/down' }).catch((reason: Error) => reason)
    expect((error as Error).message).toContain('log-header-only')
    expect((error as Error).message).toContain('不可用')
  })

  it('does not attach auth when auth=false and appends query parameters', async () => {
    const calls: StubCall[] = []
    installFetchStub((call) => {
      calls.push(call)
      return { status: 200, body: { code: 0, msg: 'ok', data: { x: 1 } } }
    })
    const response = await feishuRequest<{ data?: { x?: number } }>({
      apiName: '无鉴权接口',
      path: '/open-apis/plain',
      auth: false,
      query: { a: 1, b: 'x', skip: undefined },
    })
    expect(response.data).toEqual({ x: 1 })
    expect(calls[0]!.headers.authorization).toBeUndefined()
    expect(calls[0]!.searchParams.get('a')).toBe('1')
    expect(calls[0]!.searchParams.get('b')).toBe('x')
    expect(calls[0]!.searchParams.has('skip')).toBe(false)
  })
})

describe('feishu client safe retries and token inflight', () => {
  it('honors Retry-After on 429 and retries at most twice (including POST)', async () => {
    vi.useFakeTimers()
    let attempts = 0
    const stub = installFetchStub(() => {
      attempts += 1
      if (attempts === 1) return { status: 429, body: { code: 99991400, msg: 'rate limited' }, headers: { 'retry-after': '2' } }
      return { status: 200, body: { code: 0, msg: 'ok', data: { ok: true } } }
    })
    const pending = feishuRequest<{ data?: { ok?: boolean } }>({ apiName: '限流写', path: '/open-apis/write', method: 'POST', body: { a: 1 }, auth: false })
    await vi.advanceTimersByTimeAsync(1999)
    expect(stub.apiCalls()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    const response = await pending
    expect(response.data).toEqual({ ok: true })
    expect(stub.apiCalls()).toHaveLength(2)

    const always = installFetchStub(() => ({ status: 429, body: { code: 99991400, msg: 'rate limited' }, headers: { 'retry-after': '0' } }))
    const error = await feishuRequest({ apiName: '限流写', path: '/open-apis/write', method: 'POST', body: { a: 1 }, auth: false }).catch((reason: Error) => reason)
    expect(error.message).toContain('HTTP 429')
    expect(always.apiCalls()).toHaveLength(3)
  })

  it('refreshes the token once on 401 or envelope code 99991663 and retries the request', async () => {
    let apiAttempts = 0
    const httpStub = installFetchStub(() => {
      apiAttempts += 1
      if (apiAttempts === 1) return { status: 401, body: { code: 99991663, msg: 'token invalid' } }
      return { status: 200, body: { code: 0, msg: 'ok', data: { ok: true } } }
    })
    const response = await feishuRequest<{ data?: { ok?: boolean } }>({ apiName: '读接口', path: '/open-apis/read' })
    expect(response.data).toEqual({ ok: true })
    expect(httpStub.tokenCalls()).toHaveLength(2)
    expect(httpStub.apiCalls()).toHaveLength(2)

    clearTokenCache()
    apiAttempts = 0
    const codeStub = installFetchStub(() => {
      apiAttempts += 1
      if (apiAttempts === 1) return { status: 200, body: { code: 99991663, msg: 'token expired' } }
      return { status: 200, body: { code: 0, msg: 'ok', data: { ok: true } } }
    })
    const envelopeResponse = await feishuRequest<{ data?: { ok?: boolean } }>({ apiName: '读接口', path: '/open-apis/read' })
    expect(envelopeResponse.data).toEqual({ ok: true })
    expect(codeStub.tokenCalls()).toHaveLength(2)
    expect(codeStub.apiCalls()).toHaveLength(2)

    clearTokenCache()
    const always401 = installFetchStub(() => ({ status: 401, body: { code: 99991663, msg: 'still invalid' } }))
    const error = await feishuRequest({ apiName: '读接口', path: '/open-apis/read' }).catch((reason: Error) => reason)
    expect(error.message).toContain('HTTP 401')
    expect(always401.tokenCalls()).toHaveLength(2)
    expect(always401.apiCalls()).toHaveLength(2)
  })

  it('retries 5xx/network failures only for idempotent requests and never for plain POST', async () => {
    const postStub = installFetchStub(() => ({ status: 503, body: { code: 503, msg: 'down' } }))
    const postError = await feishuRequest({ apiName: '写', path: '/open-apis/write', method: 'POST', body: { x: 1 }, auth: false }).catch((reason: Error) => reason)
    expect(postError.message).toContain('HTTP 503')
    expect(postStub.apiCalls()).toHaveLength(1)

    let getAttempts = 0
    const getStub = installFetchStub(() => {
      getAttempts += 1
      if (getAttempts === 1) return { status: 503, body: { code: 503, msg: 'down' }, headers: { 'retry-after': '0' } }
      return { status: 200, body: { code: 0, msg: 'ok', data: { ok: true } } }
    })
    const getResponse = await feishuRequest<{ data?: { ok?: boolean } }>({ apiName: '读', path: '/open-apis/read', auth: false })
    expect(getResponse.data).toEqual({ ok: true })
    expect(getStub.apiCalls()).toHaveLength(2)

    let searchAttempts = 0
    const searchStub = installFetchStub(() => {
      searchAttempts += 1
      if (searchAttempts === 1) return { status: 503, body: { code: 503, msg: 'down' }, headers: { 'retry-after': '0' } }
      return { status: 200, body: { code: 0, msg: 'ok', data: { items: [] } } }
    })
    const searchResponse = await feishuRequest<{ data?: { items?: unknown[] } }>({
      apiName: '搜索',
      path: '/open-apis/bitable/v1/apps/a/tables/t/records/search',
      method: 'POST',
      body: {},
      auth: false,
      idempotent: true,
    })
    expect(searchResponse.data).toEqual({ items: [] })
    expect(searchStub.apiCalls()).toHaveLength(2)

    const networkStub = installFetchStub(() => {
      throw new Error('socket hang up')
    })
    const networkError = await feishuRequest({ apiName: '写', path: '/open-apis/write', method: 'POST', body: {}, auth: false }).catch((reason: Error) => reason)
    expect(networkError.message).toContain('请求失败')
    expect(networkStub.apiCalls()).toHaveLength(1)
  })

  it('retries timeouts/network errors for GET with backoff but never for POST', async () => {
    vi.useFakeTimers()
    const getStub = installFetchStub(() => {
      if (getStub.apiCalls().length === 1) throw new Error('socket hang up')
      return { status: 200, body: { code: 0, msg: 'ok', data: { ok: true } } }
    })
    const pendingGet = feishuRequest<{ data?: { ok?: boolean } }>({ apiName: '读', path: '/open-apis/read', auth: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(getStub.apiCalls()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(500)
    const getResponse = await pendingGet
    expect(getResponse.data).toEqual({ ok: true })
    expect(getStub.apiCalls()).toHaveLength(2)

    vi.useRealTimers()
    let postCalls = 0
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      postCalls += 1
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const postError = await feishuRequest({ apiName: '写超时', path: '/open-apis/write', method: 'POST', body: {}, auth: false, timeoutMs: 10 }).catch((reason: Error) => reason)
    expect(postError.message).toContain('请求超时')
    expect(postCalls).toBe(1)
  })

  it('stops retrying when the caller aborts during a Retry-After wait', async () => {
    const stub = installFetchStub(() => ({ status: 429, body: { code: 99991400, msg: 'rate limited' }, headers: { 'retry-after': '10' } }))
    const controller = new AbortController()
    const pending = feishuRequest({ apiName: '限流写', path: '/open-apis/write', method: 'POST', body: {}, auth: false, signal: controller.signal })
    await vi.waitFor(() => expect(stub.apiCalls()).toHaveLength(1))
    controller.abort()
    await expect(pending).rejects.toThrow(/请求已取消/)
    expect(stub.apiCalls()).toHaveLength(1)
  })

  it('retries token acquisition on 429/5xx with Retry-After', async () => {
    let tokenCalls = 0
    const mock = vi.fn(async (input: any) => {
      const url = new URL(typeof input === 'string' ? input : input.url)
      if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        tokenCalls += 1
        if (tokenCalls === 1) {
          return new Response(JSON.stringify({ code: 503, msg: 'down' }), { status: 503, headers: { 'retry-after': '0' } })
        }
        return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-retried', expire: 7200 }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { ok: true } }), { status: 200 })
    })
    vi.stubGlobal('fetch', mock)
    const response = await feishuRequest<{ data?: { ok?: boolean } }>({ apiName: '读', path: '/open-apis/read' })
    expect(response.data).toEqual({ ok: true })
    expect(tokenCalls).toBe(2)
  })

  it('shares an inflight token request without letting one caller abort cancel another', async () => {
    let resolveToken: (response: Response) => void = () => {}
    const pendingToken = new Promise<Response>((resolve) => {
      resolveToken = resolve
    })
    let tokenCalls = 0
    const mock = vi.fn((input: any) => {
      const url = new URL(typeof input === 'string' ? input : input.url)
      if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        tokenCalls += 1
        return pendingToken
      }
      throw new Error(`unexpected ${url.pathname}`)
    })
    vi.stubGlobal('fetch', mock)
    const first = new AbortController()
    const second = new AbortController()
    const signalA = first.signal
    const signalB = second.signal
    const tokenA = getTenantToken(signalA)
    const tokenB = getTenantToken(signalB)
    await Promise.resolve()
    expect(tokenCalls).toBe(1)
    first.abort()
    await expect(tokenA).rejects.toThrow(/请求已取消/)
    resolveToken(new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-shared', expire: 7200 }), { status: 200 }))
    await expect(tokenB).resolves.toBe('t-shared')
    await expect(getTenantToken()).resolves.toBe('t-shared')
    expect(tokenCalls).toBe(1)
    second.abort()
  })
})

describe('feishu live cleanup deletion classification', () => {
  it('treats 1002 ("has been deleted"), deleted messages and common not-found errors as deleted', () => {
    expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格状态', status: 200, code: 1002, msg: 'has been deleted' }))).toBe(true)
    expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格状态', status: 200, code: 1002, msg: '任意说明' }))).toBe(true)
    expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格状态', status: 200, code: 99999, msg: 'has been deleted' }))).toBe(true)
    expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格状态', status: 200, code: 99999, msg: 'already deleted' }))).toBe(true)
    expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格状态', status: 200, code: 99999, msg: '资源已被删除' }))).toBe(true)
    expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格状态', status: 404, msg: 'not found' }))).toBe(true)
    for (const code of [1254040, 1254003, 1061003, 1061007, 91402, '1002', '1254040']) {
      expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格状态', status: 200, code, msg: 'x' })), String(code)).toBe(true)
    }
  })

  it('keeps permission, server, generic and non-Feishu errors as real failures', () => {
    expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格状态', status: 403, code: 1061004, msg: 'forbidden' }))).toBe(false)
    expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格已删除', status: 403, code: 1061004, msg: 'forbidden' }))).toBe(false)
    expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格状态', status: 200, code: 1254002, msg: 'internal error' }))).toBe(false)
    expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格状态', status: 500, code: 500, msg: 'server exploded' }))).toBe(false)
    expect(isBaseDeletedError(new FeishuApiError({ apiName: '确认临时测试多维表格状态', status: 200, code: 1254041, msg: 'table id not found' }))).toBe(false)
    expect(isBaseDeletedError(new Error('network down'))).toBe(false)
    expect(isBaseDeletedError(null)).toBe(false)
  })
})
