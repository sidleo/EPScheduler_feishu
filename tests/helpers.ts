import { readFileSync } from 'node:fs'
import { vi } from 'vitest'
import { createPluginTestHost, type PluginTestHost, type PluginTestHostOptions } from '@epscheduler/plugin-tooling'
import plugin from '../src/index.js'
import { clearTokenCache } from '../src/client.js'

export const MANIFEST = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, any>

export async function makeHost(options: PluginTestHostOptions = {}): Promise<PluginTestHost> {
  return await createPluginTestHost(plugin, { manifest: MANIFEST, engineVersion: '1.0.0', ...options })
}

export function setFeishuEnv(overrides: Record<string, string | undefined> = {}): void {
  process.env.EPS_FEISHU_APP_ID = 'cli_test_app'
  process.env.EPS_FEISHU_APP_SECRET = 'test_secret_value'
  delete process.env.EPS_FEISHU_BASE_URL
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  clearTokenCache()
}

export function clearFeishuEnv(): void {
  delete process.env.EPS_FEISHU_APP_ID
  delete process.env.EPS_FEISHU_APP_SECRET
  delete process.env.EPS_FEISHU_BASE_URL
  clearTokenCache()
}

export interface StubCall {
  url: string
  path: string
  searchParams: URLSearchParams
  method: string
  headers: Record<string, string>
  body: any
}

export interface StubResponse {
  status?: number
  body?: unknown
  headers?: Record<string, string>
}

export interface FetchStub {
  calls: StubCall[]
  apiCalls: () => StubCall[]
  tokenCalls: () => StubCall[]
  mock: ReturnType<typeof vi.fn>
}

/**
 * Install a global fetch stub. Auth token requests are auto-answered with a
 * fixed token unless `tokenResponse` overrides the body/status; every other
 * request goes to `handler`.
 */
export function installFetchStub(
  handler: (call: StubCall) => StubResponse | Promise<StubResponse>,
  options: { tokenResponse?: StubResponse } = {},
): FetchStub {
  const calls: StubCall[] = []
  const mock = vi.fn(async (input: any, init: any = {}) => {
    const url = new URL(typeof input === 'string' ? input : input?.url ?? String(input))
    const headers: Record<string, string> = {}
    const rawHeaders = init.headers ?? {}
    if (typeof rawHeaders.forEach === 'function' && !Array.isArray(rawHeaders)) {
      rawHeaders.forEach((value: string, key: string) => {
        headers[key.toLowerCase()] = value
      })
    } else if (Array.isArray(rawHeaders)) {
      for (const [key, value] of rawHeaders) headers[String(key).toLowerCase()] = String(value)
    } else {
      for (const [key, value] of Object.entries(rawHeaders)) headers[key.toLowerCase()] = String(value)
    }
    let body: any = init.body
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body)
      } catch {
        // keep raw text body
      }
    }
    const call: StubCall = {
      url: url.toString(),
      path: url.pathname,
      searchParams: url.searchParams,
      method: init.method ?? 'GET',
      headers,
      body,
    }
    calls.push(call)
    let response: StubResponse
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      response = options.tokenResponse ?? {
        status: 200,
        body: { code: 0, msg: 'ok', tenant_access_token: 't-tenant-1', expire: 7200 },
      }
    } else {
      response = await handler(call)
    }
    const status = response.status ?? 200
    const payload = response.body === undefined ? { code: 0, msg: 'ok', data: {} } : response.body
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
    return new Response(text, {
      status,
      headers: { 'content-type': 'application/json', ...(response.headers ?? {}) },
    })
  })
  vi.stubGlobal('fetch', mock)
  return {
    calls,
    mock,
    tokenCalls: () => calls.filter((call) => call.path === '/open-apis/auth/v3/tenant_access_token/internal'),
    apiCalls: () => calls.filter((call) => call.path !== '/open-apis/auth/v3/tenant_access_token/internal'),
  }
}

export function sheetMetainfoResponse(sheets: Array<Record<string, unknown>>): StubResponse {
  return { status: 200, body: { code: 0, msg: 'ok', data: { sheets } } }
}

/** Raw Feishu metainfo response shape (camelCase fields, as returned by the real API). */
export const DEFAULT_SHEETS = [
  { sheetId: 's1', title: 'Sheet1', rowCount: 100, columnCount: 5, index: 0, frozenRowCount: 0 },
  { sheetId: 's2', title: 'Other', rowCount: 10, columnCount: 2, index: 1, frozenRowCount: 0 },
]

/** Old SDK get_metainfo normalization: {sheet_id,title,row_count,column_count}. */
export const NORMALIZED_SHEETS = [
  { sheet_id: 's1', title: 'Sheet1', row_count: 100, column_count: 5 },
  { sheet_id: 's2', title: 'Other', row_count: 10, column_count: 2 },
]

export function toolOutput(output: unknown): StubResponse {
  return { status: 200, body: { code: 0, msg: 'ok', data: { output: JSON.stringify(output) } } }
}
