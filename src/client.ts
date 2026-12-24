import { createHash } from 'node:crypto'
import { errorMessage, isPlainObject, truncate } from './util.js'

export const DEFAULT_BASE_URL = 'https://open.feishu.cn'
export const DEFAULT_TIMEOUT_MS = 30_000
const MAX_RATE_LIMIT_RETRIES = 2
const MAX_TRANSIENT_RETRIES = 2
const RETRY_BASE_DELAY_MS = 500
const TOKEN_INVALID_CODE = '99991663'

type TransportErrorKind = 'timeout' | 'cancel' | 'network' | 'read'

class TransportError extends Error {
  readonly kind: TransportErrorKind

  constructor(message: string, kind: TransportErrorKind) {
    super(message)
    this.name = 'TransportError'
    this.kind = kind
  }
}

export interface FeishuCredentials {
  appId: string
  appSecret: string
  baseUrl: string
}

export interface FeishuApiErrorInit {
  apiName: string
  status?: number
  code?: number | string
  msg?: string
  logId?: string
}

export class FeishuApiError extends Error {
  readonly apiName: string
  readonly status?: number
  readonly code?: number | string
  readonly logId?: string

  constructor(init: FeishuApiErrorInit) {
    const parts = [`飞书 API ${init.apiName} 失败`]
    if (init.status !== undefined) parts.push(`HTTP ${init.status}`)
    if (init.code !== undefined) parts.push(`code=${init.code}`)
    if (init.msg) parts.push(init.msg)
    if (init.logId) parts.push(`log_id=${init.logId}`)
    super(parts.join('；'))
    this.name = 'FeishuApiError'
    this.apiName = init.apiName
    this.status = init.status
    this.code = init.code
    this.logId = init.logId
  }
}

/** Read Feishu app credentials from the generic environment variables. */
export function readFeishuCredentials(): FeishuCredentials {
  const appId = (process.env.EPS_FEISHU_APP_ID ?? '').trim()
  const appSecret = (process.env.EPS_FEISHU_APP_SECRET ?? '').trim()
  if (appId === '' || appSecret === '') {
    throw new Error('缺少飞书应用凭据：请设置环境变量 EPS_FEISHU_APP_ID 和 EPS_FEISHU_APP_SECRET')
  }
  const rawBase = (process.env.EPS_FEISHU_BASE_URL ?? '').trim() || DEFAULT_BASE_URL
  let baseUrl: string
  try {
    const parsed = new URL(rawBase)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol')
    baseUrl = rawBase.replace(/\/+$/, '')
  } catch {
    throw new Error(`环境变量 EPS_FEISHU_BASE_URL 不是合法的 http(s) 地址: ${rawBase}`)
  }
  return { appId, appSecret, baseUrl }
}

interface TokenCacheEntry {
  token: string
  expiresAt: number
}

const tokenCache = new Map<string, TokenCacheEntry>()
const inflightTokens = new Map<string, Promise<string>>()
const tokenGeneration = new Map<string, number>()

/** Clear the in-process tenant_access_token cache (primarily for tests). */
export function clearTokenCache(): void {
  tokenCache.clear()
  inflightTokens.clear()
  tokenGeneration.clear()
}

function tokenCacheKey(creds: FeishuCredentials): string {
  const secretHash = createHash('sha256').update(creds.appSecret).digest('hex')
  return `${creds.baseUrl}|${creds.appId}|${secretHash}`
}

interface RawHttpResult {
  status: number
  ok: boolean
  statusText: string
  text: string
  headers?: Headers
}

async function readResponseText(response: Response): Promise<string> {
  if (typeof response.text === 'function') return await response.text()
  if (typeof response.json === 'function') return JSON.stringify(await response.json())
  return ''
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  options: { apiName: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<RawHttpResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (options.signal?.aborted) throw new TransportError(`飞书 API ${options.apiName} 请求已取消`, 'cancel')
  const controller = new AbortController()
  let timedOut = false
  const onAbort = (): void => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    let response: Response
    try {
      response = await fetch(url, { ...init, signal: controller.signal })
    } catch (error) {
      if (timedOut) throw new TransportError(`飞书 API ${options.apiName} 请求超时（${Math.max(1, Math.round(timeoutMs / 1000))}s）`, 'timeout')
      if (options.signal?.aborted) throw new TransportError(`飞书 API ${options.apiName} 请求已取消`, 'cancel')
      throw new TransportError(`飞书 API ${options.apiName} 请求失败: ${errorMessage(error)}`, 'network')
    }
    let text: string
    try {
      text = await readResponseText(response)
    } catch (error) {
      if (timedOut) throw new TransportError(`飞书 API ${options.apiName} 请求超时（${Math.max(1, Math.round(timeoutMs / 1000))}s）`, 'timeout')
      if (options.signal?.aborted) throw new TransportError(`飞书 API ${options.apiName} 请求已取消`, 'cancel')
      throw new TransportError(`飞书 API ${options.apiName} 读取响应失败: ${errorMessage(error)}`, 'read')
    }
    return {
      status: response.status,
      ok: response.ok,
      statusText: response.statusText ?? '',
      text,
      headers: response.headers,
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

function retryBackoff(attempt: number): number {
  return RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1)
}

function parseRetryAfter(headers: Headers | undefined): number | null {
  if (!headers || typeof headers.get !== 'function') return null
  const raw = headers.get('retry-after')
  if (raw === null || raw.trim() === '') return null
  const seconds = Number(raw.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const dateMs = Date.parse(raw)
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now())
  return null
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function sleepWithSignal(ms: number, signal: AbortSignal | undefined, apiName: string): Promise<void> {
  if (signal?.aborted) throw new TransportError(`飞书 API ${apiName} 请求已取消`, 'cancel')
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new TransportError(`飞书 API ${apiName} 请求已取消`, 'cancel'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isRetryableTransientStatus(status: number | undefined): boolean {
  return status !== undefined && (status >= 500 || status === 408)
}

function headerLogId(headers: Headers | undefined): string | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined
  const value = headers.get('x-tt-logid') ?? headers.get('x-request-id') ?? undefined
  return value || undefined
}

interface FeishuEnvelope {
  code?: number
  msg?: string
  log_id?: string
  data?: unknown
  [key: string]: unknown
}

function parseEnvelope(apiName: string, result: RawHttpResult): FeishuEnvelope {
  let parsed: unknown
  let parseError: string | null = null
  if (result.text.trim() !== '') {
    try {
      parsed = JSON.parse(result.text)
    } catch (error) {
      parseError = errorMessage(error)
    }
  }
  const envelope = isPlainObject(parsed) ? (parsed as FeishuEnvelope) : undefined
  const code = envelope && (typeof envelope.code === 'number' || typeof envelope.code === 'string') ? envelope.code : undefined
  const msg = envelope && typeof envelope.msg === 'string' ? envelope.msg : ''
  const logId = (envelope && typeof envelope.log_id === 'string' && envelope.log_id) || headerLogId(result.headers)
  if (!result.ok) {
    throw new FeishuApiError({
      apiName,
      status: result.status,
      code,
      msg: msg || result.statusText || `HTTP ${result.status}`,
      logId,
    })
  }
  if (!envelope) {
    throw new FeishuApiError({
      apiName,
      status: result.status,
      msg: parseError ? `响应不是合法 JSON: ${truncate(result.text, 200)}` : '响应为空或不是 JSON 对象',
      logId: headerLogId(result.headers),
    })
  }
  if (envelope.code !== undefined && envelope.code !== 0) {
    throw new FeishuApiError({
      apiName,
      status: result.status,
      code: envelope.code,
      msg: msg || '未知错误',
      logId,
    })
  }
  return envelope
}

interface TokenResult {
  token: string
  ttlMs: number
}

function invalidateTenantToken(creds: FeishuCredentials): void {
  const key = tokenCacheKey(creds)
  tokenCache.delete(key)
  inflightTokens.delete(key)
  tokenGeneration.set(key, (tokenGeneration.get(key) ?? 0) + 1)
}

async function requestTenantToken(creds: FeishuCredentials): Promise<TokenResult> {
  const apiName = 'tenant_access_token'
  const url = `${creds.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
    body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
  }
  let rateLimitRetries = 0
  let transientRetries = 0
  for (;;) {
    let result: RawHttpResult
    try {
      // Token acquisition is shared across callers and intentionally uses its own
      // timeout/signal so one caller's cancellation cannot abort another caller.
      result = await fetchWithTimeout(url, init, { apiName, timeoutMs: DEFAULT_TIMEOUT_MS })
    } catch (error) {
      if (error instanceof TransportError && error.kind !== 'cancel' && transientRetries < MAX_TRANSIENT_RETRIES) {
        transientRetries += 1
        await sleep(retryBackoff(transientRetries))
        continue
      }
      throw error
    }
    let envelope: FeishuEnvelope
    try {
      envelope = parseEnvelope(apiName, result)
    } catch (error) {
      if (error instanceof FeishuApiError && error.status === 429 && rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
        rateLimitRetries += 1
        const delay = parseRetryAfter(result.headers) ?? retryBackoff(rateLimitRetries)
        await sleep(delay)
        continue
      }
      if (error instanceof FeishuApiError && isRetryableTransientStatus(error.status) && transientRetries < MAX_TRANSIENT_RETRIES) {
        transientRetries += 1
        const delay = parseRetryAfter(result.headers) ?? retryBackoff(transientRetries)
        await sleep(delay)
        continue
      }
      throw error
    }
    const token = envelope.tenant_access_token
    if (typeof token !== 'string' || token === '') {
      throw new FeishuApiError({
        apiName,
        status: result.status,
        code: typeof envelope.code === 'number' ? envelope.code : undefined,
        msg: '响应缺少 tenant_access_token',
        logId: typeof envelope.log_id === 'string' ? envelope.log_id : headerLogId(result.headers),
      })
    }
    const rawExpire = Number(envelope.expire)
    // Missing/invalid expire falls back to Feishu's default 7200s (old behaviour).
    const expire = Number.isFinite(rawExpire) && rawExpire > 0 ? rawExpire : 7200
    const ttlMs = Math.max((expire - 60) * 1000, 1000)
    return { token, ttlMs }
  }
}

async function waitForToken(promise: Promise<string>, signal?: AbortSignal): Promise<string> {
  if (!signal) return await promise
  if (signal.aborted) throw new Error('飞书 API tenant_access_token 请求已取消')
  return await new Promise<string>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error('飞书 API tenant_access_token 请求已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** Obtain a cached tenant_access_token for the configured app. */
export async function getTenantToken(signal?: AbortSignal, _timeoutMs?: number): Promise<string> {
  const creds = readFeishuCredentials()
  const key = tokenCacheKey(creds)
  const cached = tokenCache.get(key)
  if (cached && Date.now() < cached.expiresAt) return cached.token
  if (cached) tokenCache.delete(key)
  let promise = inflightTokens.get(key)
  if (!promise) {
    const generation = tokenGeneration.get(key) ?? 0
    promise = requestTenantToken(creds)
      .then((result) => {
        if ((tokenGeneration.get(key) ?? 0) === generation) {
          tokenCache.set(key, { token: result.token, expiresAt: Date.now() + result.ttlMs })
        }
        return result.token
      })
      .finally(() => {
        if (inflightTokens.get(key) === promise) inflightTokens.delete(key)
      })
    // The shared token request may finish after every waiter has been cancelled;
    // keep its rejection observed so Node does not report an unhandled rejection.
    void promise.catch(() => {})
    inflightTokens.set(key, promise)
  }
  return await waitForToken(promise, signal)
}

export interface FeishuRequestOptions {
  apiName: string
  path: string
  method?: string
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  signal?: AbortSignal
  timeoutMs?: number
  /** Attach the tenant_access_token Authorization header (default true). */
  auth?: boolean
  /**
   * Mark the request as safe to retry on transient failures (5xx/408/timeout/network).
   * Defaults to true for GET and false for other methods; read-only POST endpoints
   * such as bitable records/search can opt in. 429 and token-invalid 401 retries are
   * handled separately and are safe for non-idempotent POST requests as well.
   */
  idempotent?: boolean
}

/**
 * Send a Feishu OpenAPI request. Handles credentials, token caching,
 * timeout/cancellation, bounded retries (429 with Retry-After max 2; token-invalid
 * 401/99991663 refreshes the token once; transient failures only for idempotent
 * requests), non-2xx responses and non-zero envelope `code`.
 * Error messages include the API name, code, msg and log_id, and never include
 * the app secret or bearer token.
 */
export async function feishuRequest<T = FeishuEnvelope>(options: FeishuRequestOptions): Promise<T> {
  if (options.signal?.aborted) throw new Error(`飞书 API ${options.apiName} 请求已取消`)
  const creds = readFeishuCredentials()
  const method = (options.method ?? 'GET').toUpperCase()
  const idempotent = options.idempotent ?? method === 'GET'
  let token: string | undefined
  if (options.auth !== false) token = await getTenantToken(options.signal, options.timeoutMs)
  let body: string | undefined
  if (options.body !== undefined) body = JSON.stringify(options.body)
  const url = new URL(`${creds.baseUrl}${options.path}`)
  if (options.query) {
    for (const [key, value] of Object.entries(options.query)) {
      if (value === undefined) continue
      url.searchParams.append(key, String(value))
    }
  }
  let rateLimitRetries = 0
  let transientRetries = 0
  let tokenRetries = 0
  for (;;) {
    if (options.signal?.aborted) throw new Error(`飞书 API ${options.apiName} 请求已取消`)
    const headers: Record<string, string> = { accept: 'application/json' }
    if (token !== undefined) headers.authorization = `Bearer ${token}`
    if (options.body !== undefined) headers['content-type'] = 'application/json; charset=utf-8'
    let result: RawHttpResult
    try {
      result = await fetchWithTimeout(
        url.toString(),
        { method, headers, body },
        { apiName: options.apiName, signal: options.signal, timeoutMs: options.timeoutMs },
      )
    } catch (error) {
      if (error instanceof TransportError && error.kind !== 'cancel' && idempotent && transientRetries < MAX_TRANSIENT_RETRIES) {
        transientRetries += 1
        await sleepWithSignal(retryBackoff(transientRetries), options.signal, options.apiName)
        continue
      }
      throw error
    }
    try {
      return parseEnvelope(options.apiName, result) as T
    } catch (error) {
      if (!(error instanceof FeishuApiError)) throw error
      const codeText = error.code === undefined ? '' : String(error.code)
      if ((error.status === 401 || codeText === TOKEN_INVALID_CODE) && options.auth !== false && tokenRetries === 0) {
        tokenRetries += 1
        invalidateTenantToken(creds)
        token = await getTenantToken(options.signal, options.timeoutMs)
        continue
      }
      if (error.status === 429 && rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
        rateLimitRetries += 1
        const delay = parseRetryAfter(result.headers) ?? retryBackoff(rateLimitRetries)
        await sleepWithSignal(delay, options.signal, options.apiName)
        continue
      }
      if (idempotent && isRetryableTransientStatus(error.status) && transientRetries < MAX_TRANSIENT_RETRIES) {
        transientRetries += 1
        const attempt = transientRetries
        const delay = parseRetryAfter(result.headers) ?? retryBackoff(attempt)
        await sleepWithSignal(delay, options.signal, options.apiName)
        continue
      }
      throw error
    }
  }
}
