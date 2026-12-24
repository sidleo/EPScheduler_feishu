/**
 * 本地假飞书开放平台 HTTP 服务（仅测试用，不访问外网）：
 *  - POST /open-apis/auth/v3/tenant_access_token/internal
 *  - POST /open-apis/im/v1/messages?receive_id_type=chat_id
 *  - GET  /open-apis/sheets/v2/spreadsheets/{token}/metainfo
 *  - POST /open-apis/sheet_ai/v2/spreadsheets/{token}/tools/invoke_read|invoke_write
 *  - POST /open-apis/bitable/v1/apps/{app}/tables/{table}/records/search
 * 带内存电子表格网格/筛选对象/多维表格分页数据集与一次性错误注入，便于黑盒验证请求形状与状态变化。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export interface FeishuRequestRecord {
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string | string[] | undefined>
  body: any
  rawBody: string
}

export interface FakeSheetDef {
  sheetId: string
  title: string
  rowCount: number
  columnCount: number
}

interface FakeSheetState extends FakeSheetDef {
  cells: Map<string, unknown>
  filters: Record<string, unknown>[]
}

interface FakeSpreadsheet {
  token: string
  sheets: FakeSheetState[]
}

export interface FakeFailRule {
  pathIncludes?: string
  method?: string
  status?: number
  body?: unknown
  headers?: Record<string, string>
  rawBody?: string
}

export interface FakeBitableOptions {
  /** 每页最多返回条数（用于强制分页，即使请求 page_size 更大）。 */
  maxPerPage?: number
  /** 若设置，后续页重复返回同一 page_token（验证重复 token 终止循环）。 */
  repeatToken?: string
  /** 一次性注入的下一次响应错误。 */
  failOnce?: FakeFailRule
}

export interface FakeFeishuOptions {
  appId?: string
  appSecret?: string
  tokenPrefix?: string
  expireSeconds?: number
}

export interface FakeFeishu {
  baseUrl: string
  requests: FeishuRequestRecord[]
  messages: any[]
  toolCalls: { kind: 'read' | 'write'; tool: string; input: any; spreadsheet: string }[]
  tokenCalls: number
  issuedTokens: string[]
  addSpreadsheet(token: string, sheets: FakeSheetDef[], filters?: Record<string, Record<string, unknown>[]>): void
  setCells(token: string, sheetId: string, startRow: number, startCol: number, rows: unknown[][]): void
  getCell(token: string, sheetId: string, row: number, col: number): unknown
  setFilter(token: string, sheetId: string, filter: Record<string, unknown> | null): void
  getFilter(token: string, sheetId: string): Record<string, unknown> | null
  setBitable(appToken: string, tableId: string, items: any[], options?: FakeBitableOptions): void
  failNext(rule: FakeFailRule): void
  clearRequests(): void
  close(): Promise<void>
}

export function colToNumber(col: string): number {
  let n = 0
  for (const ch of col.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n
}

export function numberToCol(n: number): string {
  let s = ''
  let x = n
  while (x > 0) {
    const rem = (x - 1) % 26
    s = String.fromCharCode(65 + rem) + s
    x = Math.floor((x - 1) / 26)
  }
  return s
}

export function parseA1(raw: string): { startCol: number; startRow: number; endCol: number; endRow: number } {
  let text = raw.trim()
  const bang = text.lastIndexOf('!')
  if (bang !== -1) text = text.slice(bang + 1).trim()
  const m = /^([A-Za-z]+)([1-9]\d*)(?::([A-Za-z]+)([1-9]\d*))?$/.exec(text)
  if (!m) throw new Error(`invalid A1 range: ${raw}`)
  const startCol = colToNumber(m[1]!)
  const startRow = Number(m[2])
  const endCol = m[3] ? colToNumber(m[3]) : startCol
  const endRow = m[4] ? Number(m[4]) : startRow
  return { startCol, startRow, endCol, endRow }
}

const cellKey = (row: number, col: number) => `${row}:${col}`

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(''))
  })
}

export async function startFakeFeishu(options: FakeFeishuOptions = {}): Promise<FakeFeishu> {
  const appId = options.appId ?? 'cli_fake_app'
  const appSecret = options.appSecret ?? 'fake-app-secret'
  const tokenPrefix = options.tokenPrefix ?? 'fake-tenant-token'
  const expireSeconds = options.expireSeconds ?? 7200

  const requests: FeishuRequestRecord[] = []
  const messages: any[] = []
  const toolCalls: FakeFeishu['toolCalls'] = []
  const issuedTokens: string[] = []
  const spreadsheets = new Map<string, FakeSpreadsheet>()
  const bitables = new Map<string, { items: any[]; options: FakeBitableOptions; cursors: Map<string, number> }>()
  const failQueue: FakeFailRule[] = []
  let tokenCalls = 0
  let server: Server
  let baseUrl = ''

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body)
    const ct = typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8'
    res.writeHead(status, { 'content-type': ct, ...headers })
    res.end(payload)
  }

  const findSheet = (spreadsheetToken: string, sheetId: string): FakeSheetState | undefined => {
    const book = spreadsheets.get(spreadsheetToken)
    if (!book) return undefined
    return book.sheets.find((s) => s.sheetId === sheetId)
  }

  /** 真实旧 Sheet AI 网关按 sheet_name（工作表标题）定位；不接受 sheet_id 代替。 */
  const findSheetByName = (spreadsheetToken: string, sheetName: unknown): FakeSheetState | undefined => {
    if (typeof sheetName !== 'string' || sheetName === '') return undefined
    const book = spreadsheets.get(spreadsheetToken)
    if (!book) return undefined
    return book.sheets.find((s) => s.title === sheetName)
  }

  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      let path: string
      try {
        path = decodeURIComponent(url.pathname)
      } catch {
        path = url.pathname
      }
      const rawBody = await readBody(req)
      let body: any = undefined
      if (rawBody.trim() !== '') {
        try {
          body = JSON.parse(rawBody)
        } catch {
          body = rawBody
        }
      }
      const headers = req.headers as Record<string, string | string[] | undefined>
      requests.push({
        method: req.method ?? 'GET',
        path,
        query: Object.fromEntries(url.searchParams.entries()),
        headers,
        body,
        rawBody,
      })

      // tenant token 端点请求计数（无论是否被一次性错误注入拦截）
      if (req.method === 'POST' && path === '/open-apis/auth/v3/tenant_access_token/internal') tokenCalls += 1

      // 一次性错误注入
      const idx = failQueue.findIndex(
        (r) =>
          (!r.pathIncludes || path.includes(r.pathIncludes)) &&
          (!r.method || r.method.toUpperCase() === (req.method ?? '').toUpperCase()),
      )
      if (idx >= 0) {
        const rule = failQueue.splice(idx, 1)[0]!
        const payload = rule.rawBody ?? rule.body ?? { msg: 'injected failure' }
        return send(res, rule.status ?? 200, payload, rule.headers ?? {})
      }

      // ---- tenant_access_token ----
      if (req.method === 'POST' && path === '/open-apis/auth/v3/tenant_access_token/internal') {
        if (!body || body.app_id !== appId || body.app_secret !== appSecret) {
          return send(res, 200, { code: 10003, msg: 'invalid app credentials', log_id: 'log_tok_invalid' })
        }
        const token = `${tokenPrefix}-${issuedTokens.length + 1}`
        issuedTokens.push(token)
        return send(res, 200, { code: 0, msg: 'ok', tenant_access_token: token, expire: expireSeconds })
      }

      // 其余接口需要 Bearer token
      const authHeader = typeof headers.authorization === 'string' ? headers.authorization : ''
      if (!authHeader.startsWith('Bearer ') || !issuedTokens.includes(authHeader.slice(7))) {
        return send(res, 200, { code: 99991663, msg: 'invalid access token', log_id: 'log_auth_invalid' })
      }

      // ---- 发送消息 ----
      if (req.method === 'POST' && path === '/open-apis/im/v1/messages') {
        messages.push(body)
        return send(res, 200, { code: 0, msg: 'ok', data: { message_id: `om_fake_${messages.length}` } })
      }

      // ---- 电子表格 metainfo ----
      let m: RegExpExecArray | null
      if (req.method === 'GET' && (m = /^\/open-apis\/sheets\/v2\/spreadsheets\/([^/]+)\/metainfo$/.exec(path))) {
        const book = spreadsheets.get(m[1]!)
        if (!book) return send(res, 200, { code: 99001, msg: 'spreadsheet not found', log_id: 'log_sheet_missing' })
        return send(res, 200, {
          code: 0,
          msg: 'ok',
          data: {
            // 真实飞书 metainfo 原始字段为 camelCase（sheetId/rowCount/columnCount）；节点负责归一化为 snake_case
            sheets: book.sheets.map((s) => ({
              sheetId: s.sheetId,
              title: s.title,
              rowCount: s.rowCount,
              columnCount: s.columnCount,
            })),
          },
        })
      }

      // ---- 电子表格 AI 工具网关 ----
      if (
        req.method === 'POST' &&
        (m = /^\/open-apis\/sheet_ai\/v2\/spreadsheets\/([^/]+)\/tools\/invoke_(read|write)$/.exec(path))
      ) {
        const spreadsheetToken = m[1]!
        const kind = m[2] as 'read' | 'write'
        const toolName = body?.tool_name
        let input: any
        try {
          input = typeof body?.input === 'string' ? JSON.parse(body.input) : body?.input
        } catch {
          return send(res, 200, { code: 40001, msg: 'invalid tool input', log_id: 'log_tool_input' })
        }
        if (typeof toolName !== 'string') {
          return send(res, 200, { code: 40002, msg: 'missing tool_name', log_id: 'log_tool_name' })
        }
        toolCalls.push({ kind, tool: toolName, input, spreadsheet: spreadsheetToken })

        if (toolName === 'get_cell_ranges') {
          const sheet = findSheetByName(spreadsheetToken, input?.sheet_name)
          if (!sheet) return send(res, 200, { code: 40003, msg: 'sheet not found (get_cell_ranges requires sheet_name)', log_id: 'log_tool_sheet' })
          const range = parseA1(String(input?.ranges?.[0] ?? ''))
          const cells: unknown[][] = []
          for (let r = range.startRow; r <= range.endRow; r++) {
            const row: unknown[] = []
            for (let c = range.startCol; c <= range.endCol; c++) {
              const v = sheet.cells.get(cellKey(r, c))
              // 真实旧网关形状：有值单元格为 {value: v}，空单元格为 {}
              row.push(v === undefined || v === null ? {} : { value: v })
            }
            cells.push(row)
          }
          return send(res, 200, { code: 0, data: { output: JSON.stringify({ ranges: [{ cells }] }) } })
        }

        if (toolName === 'set_cell_range') {
          const sheet = findSheetByName(spreadsheetToken, input?.sheet_name)
          if (!sheet) return send(res, 200, { code: 40003, msg: 'sheet not found (set_cell_range requires sheet_name)', log_id: 'log_tool_sheet' })
          // 真实旧网关形状：每格必须是 {"value": v} 或空值 {}（不接受 null/原始标量）
          const cells = input?.cells
          const valid =
            Array.isArray(cells) &&
            cells.every(
              (row: unknown) =>
                Array.isArray(row) &&
                row.every((cell: any) => cell !== null && typeof cell === 'object' && !Array.isArray(cell) &&
                  (Object.keys(cell).length === 0 || (Object.keys(cell).length === 1 && Object.prototype.hasOwnProperty.call(cell, 'value')))),
            )
          if (!valid) {
            return send(res, 200, { code: 40010, msg: 'invalid set_cell_range cells: each cell must be {"value": v} or {}', log_id: 'log_tool_cells' })
          }
          const range = parseA1(String(input?.range ?? ''))
          cells.forEach((row: any[], ri: number) => {
            row.forEach((cell: any, ci: number) => {
              const key = cellKey(range.startRow + ri, range.startCol + ci)
              if (Object.keys(cell).length === 0) sheet.cells.delete(key)
              else sheet.cells.set(key, cell.value)
            })
          })
          return send(res, 200, { code: 0, data: { output: JSON.stringify({ updated: true }) } })
        }

        if (toolName === 'clear_cell_range') {
          const sheet = findSheetByName(spreadsheetToken, input?.sheet_name)
          if (!sheet) return send(res, 200, { code: 40003, msg: 'sheet not found (clear_cell_range requires sheet_name)', log_id: 'log_tool_sheet' })
          const range = parseA1(String(input?.range ?? ''))
          for (let r = range.startRow; r <= range.endRow; r++) {
            for (let c = range.startCol; c <= range.endCol; c++) sheet.cells.delete(cellKey(r, c))
          }
          return send(res, 200, { code: 0, data: { output: JSON.stringify({ cleared: true }) } })
        }

        if (toolName === 'get_filter_objects') {
          const sheet = findSheet(spreadsheetToken, String(input?.sheet_id ?? ''))
          if (!sheet) return send(res, 200, { code: 40003, msg: 'sheet not found', log_id: 'log_tool_sheet' })
          // 真实旧网关响应形状：output.sheets[].filters[]（sheet 级筛选 filter_id == sheet_id）
          return send(res, 200, { code: 0, data: { output: JSON.stringify({ sheets: [{ sheet_id: sheet.sheetId, filters: sheet.filters }] }) } })
        }

        if (toolName === 'manage_filter_object') {
          const sheet = findSheet(spreadsheetToken, String(input?.sheet_id ?? ''))
          if (!sheet) return send(res, 200, { code: 40003, msg: 'sheet not found', log_id: 'log_tool_sheet' })
          const props = input?.properties
          const validProps =
            input?.operation === 'update' &&
            typeof input?.filter_id === 'string' && input.filter_id !== '' &&
            props !== null && typeof props === 'object' && !Array.isArray(props) &&
            typeof props.range === 'string' && Array.isArray(props.rules)
          if (!validProps) {
            return send(res, 200, { code: 40011, msg: 'invalid manage_filter_object input: expected operation=update and properties {range, rules}', log_id: 'log_tool_filter' })
          }
          const filterId = input.filter_id
          const existing = sheet.filters.find((f) => f.filter_id === filterId)
          if (existing) {
            existing.details = { ...(existing.details && typeof existing.details === 'object' ? existing.details : {}), rules: props.rules }
            existing.properties = props
            existing.operation = input.operation
          } else {
            sheet.filters.push({
              filter_id: filterId,
              details: { rules: props.rules },
              properties: props,
              operation: input.operation,
            })
          }
          return send(res, 200, { code: 0, data: { output: JSON.stringify({ ok: true, filter_id: filterId }) } })
        }

        return send(res, 200, { code: 40099, msg: `unknown tool ${toolName}`, log_id: 'log_tool_unknown' })
      }

      // ---- 多维表格读取 ----
      if (
        req.method === 'POST' &&
        (m = /^\/open-apis\/bitable\/v1\/apps\/([^/]+)\/tables\/([^/]+)\/records\/search$/.exec(path))
      ) {
        const key = `${m[1]}|${m[2]}`
        const data = bitables.get(key)
        if (!data) return send(res, 200, { code: 91402, msg: 'bitable not found', log_id: 'log_bitable_missing' })
        if (data.options.failOnce) {
          const rule = data.options.failOnce
          data.options.failOnce = undefined
          return send(res, rule.status ?? 200, rule.body ?? { msg: 'injected failure' }, rule.headers ?? {})
        }
        const pageSize = Number(url.searchParams.get('page_size') ?? '20')
        const pageToken = url.searchParams.get('page_token') ?? ''
        const maxPerPage = data.options.maxPerPage ?? 500
        let offset = 0
        if (pageToken !== '') {
          if (pageToken.startsWith('tok_')) offset = Number(pageToken.slice(4))
          else offset = data.cursors.get(pageToken) ?? 0
        }
        const take = Math.min(pageSize, maxPerPage, Math.max(0, data.items.length - offset))
        const items = data.items.slice(offset, offset + take)
        const nextOffset = offset + items.length
        const hasMore = nextOffset < data.items.length
        let nextToken = ''
        if (hasMore) {
          if (data.options.repeatToken) {
            nextToken = pageToken === data.options.repeatToken ? data.options.repeatToken : data.options.repeatToken
            data.cursors.set(nextToken, nextOffset)
          } else {
            nextToken = `tok_${nextOffset}`
          }
        }
        return send(res, 200, { code: 0, msg: 'ok', data: { items, has_more: hasMore, page_token: nextToken } })
      }

      send(res, 404, { code: 404, msg: 'fake feishu: route not found', log_id: 'log_fake_404' })
    })().catch((err) => {
      try {
        send(res, 500, { code: 500, msg: String(err?.message ?? err) })
      } catch {
        // ignore
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as any).port as number
  baseUrl = `http://127.0.0.1:${port}`

  return {
    baseUrl,
    requests,
    messages,
    toolCalls,
    issuedTokens,
    get tokenCalls() {
      return tokenCalls
    },
    addSpreadsheet(token, sheets, filters = {}) {
      spreadsheets.set(token, {
        token,
        sheets: sheets.map((s) => ({
          ...s,
          cells: new Map<string, unknown>(),
          filters: (filters[s.sheetId] ?? []).map((f) => ({ ...f })),
        })),
      })
    },
    setCells(token, sheetId, startRow, startCol, rows) {
      const sheet = findSheet(token, sheetId)
      if (!sheet) throw new Error(`fake feishu: sheet ${token}/${sheetId} not found`)
      rows.forEach((row, ri) => {
        row.forEach((value, ci) => sheet.cells.set(cellKey(startRow + ri, startCol + ci), value))
      })
    },
    getCell(token, sheetId, row, col) {
      const sheet = findSheet(token, sheetId)
      if (!sheet) throw new Error(`fake feishu: sheet ${token}/${sheetId} not found`)
      return sheet.cells.get(cellKey(row, col))
    },
    setFilter(token, sheetId, filter) {
      const sheet = findSheet(token, sheetId)
      if (!sheet) throw new Error(`fake feishu: sheet ${token}/${sheetId} not found`)
      sheet.filters = filter ? [{ ...filter }] : []
    },
    getFilter(token, sheetId) {
      const sheet = findSheet(token, sheetId)
      if (!sheet) throw new Error(`fake feishu: sheet ${token}/${sheetId} not found`)
      return sheet.filters[0] ?? null
    },
    setBitable(appToken, tableId, items, opts = {}) {
      bitables.set(`${appToken}|${tableId}`, { items, options: { ...opts }, cursors: new Map() })
    },
    failNext(rule) {
      failQueue.push(rule)
    },
    clearRequests() {
      requests.length = 0
      messages.length = 0
      toolCalls.length = 0
    },
    close() {
      return new Promise<void>((resolve) => {
        try {
          server.closeAllConnections?.()
        } catch {
          // ignore
        }
        server.close(() => resolve())
      })
    },
  }
}
