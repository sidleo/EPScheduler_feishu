import type { DryRunResult, Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { feishuRequest } from './client.js'
import { errorMessage, isPlainObject } from './util.js'

export type SheetsOp = 'read' | 'replace' | 'clear' | 'metainfo'

export interface SheetsConfig {
  spreadsheet_token: string
  sheet_name?: string
  op?: SheetsOp
  start_row?: number
  last_col?: string
  end_row?: number
  range?: string
  values?: unknown
  columns?: string[]
  skip_if_same?: boolean
  sync_filter_range?: boolean
  min_rows?: number
  max_rows?: number
  output_format?: 'matrix' | 'table'
}

export type SheetsOutput = Record<string, unknown>

const OP_OUTPUTS: Record<SheetsOp, string[]> = {
  read: ['rows', 'rowcount', 'sheet_id'],
  replace: ['changed', 'rows_written', 'rowcount', 'range', 'sheet_id'],
  clear: ['cleared_range', 'sheet_id'],
  metainfo: ['sheets', 'sheet_id', 'row_count', 'column_count'],
}

export function sheetsOutputsFromConfig(config: unknown): string[] {
  const op = (isPlainObject(config) ? config.op : undefined) as SheetsOp | undefined
  const normalized = op ?? 'read'
  if (normalized === 'read' && isPlainObject(config) && config.output_format === 'table') {
    return ['rows', 'columns', 'rowcount', 'sheet_id']
  }
  return [...(OP_OUTPUTS[normalized] ?? OP_OUTPUTS.read)]
}

// ---------------------------------------------------------------------------
// A1 / column helpers
// ---------------------------------------------------------------------------

export function columnToNumber(letters: string): number {
  const text = letters.trim().toUpperCase()
  if (!/^[A-Z]+$/.test(text)) throw new Error(`非法的列名: ${JSON.stringify(letters)}（应为 A、F、AA 等列字母）`)
  let value = 0
  for (const char of text) value = value * 26 + (char.charCodeAt(0) - 64)
  return value
}

export function numberToColumn(value: number): string {
  let n = Math.floor(value)
  if (!Number.isFinite(n) || n < 1) throw new Error(`非法的列序号: ${String(value)}`)
  let text = ''
  while (n > 0) {
    const remainder = (n - 1) % 26
    text = String.fromCharCode(65 + remainder) + text
    n = Math.floor((n - 1) / 26)
  }
  return text
}

export interface A1Range {
  startCol: number
  startRow: number
  endCol: number
  endRow: number
}

export function parseA1Range(raw: string): A1Range {
  let text = raw.trim()
  const bang = text.lastIndexOf('!')
  if (bang !== -1) text = text.slice(bang + 1).trim()
  const match = /^([A-Za-z]+)([1-9]\d*)(?::([A-Za-z]+)([1-9]\d*))?$/.exec(text)
  if (!match) throw new Error(`不是合法的 A1 范围: ${raw}（示例 A1 或 A1:F10）`)
  const startCol = columnToNumber(match[1]!)
  const startRow = Number(match[2])
  const endCol = match[3] ? columnToNumber(match[3]) : startCol
  const endRow = match[4] ? Number(match[4]) : startRow
  if (endCol < startCol || endRow < startRow) throw new Error(`A1 范围起止顺序不正确: ${raw}`)
  return { startCol, startRow, endCol, endRow }
}

function formatA1(range: A1Range): string {
  return `${numberToColumn(range.startCol)}${range.startRow}:${numberToColumn(range.endCol)}${range.endRow}`
}

function rangeFromAnchor(startCol: number, startRow: number, rows: number, cols: number): A1Range {
  return { startCol, startRow, endCol: startCol + cols - 1, endRow: startRow + rows - 1 }
}

// ---------------------------------------------------------------------------
// Cell / row normalization
// ---------------------------------------------------------------------------

/** Read-side value conversion: bool → "1"/"0", null/undefined → "". */
export function readCellValue(cell: unknown): unknown {
  if (cell === null || cell === undefined) return ''
  if (typeof cell === 'boolean') return cell ? '1' : '0'
  if (isPlainObject(cell)) {
    // Newer sheet_ai responses wrap each cell as { value, ... } or {} for empty cells.
    if (Object.prototype.hasOwnProperty.call(cell, 'value')) return readCellValue(cell.value)
    return ''
  }
  return cell
}

function isEmptyCell(value: unknown): boolean {
  return value === '' || value === null || value === undefined
}

export function trimTrailingEmptyRows(rows: unknown[][]): unknown[][] {
  const out = rows.slice()
  while (out.length > 0 && out[out.length - 1]!.every(isEmptyCell)) out.pop()
  return out
}

/** Write-side conversion to string: null/undefined → "", bool → "true"/"false", objects → JSON. */
export function stringifyWriteCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

function normalizeRowsFromCells(cells: unknown): unknown[][] {
  if (!Array.isArray(cells)) return []
  return cells.map((row) => (Array.isArray(row) ? row.map(readCellValue) : []))
}

function rowsToComparableString(rows: unknown[][]): string[][] {
  return rows.map((row) => row.map((cell) => (cell === null || cell === undefined ? '' : typeof cell === 'string' ? cell : String(cell))))
}

export function parseValuesInput(raw: unknown): unknown {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return []
    try {
      return JSON.parse(trimmed)
    } catch (error) {
      throw new Error(`values 不是合法 JSON: ${errorMessage(error)}`)
    }
  }
  return raw
}

/**
 * Normalize the replace `values` payload (2D array, object array + columns,
 * or their JSON string) into a rectangular matrix of strings, applying
 * min_rows / max_rows checks.
 */
export function prepareWriteRows(config: SheetsConfig): string[][] {
  const parsed = parseValuesInput(config.values ?? [])
  if (!Array.isArray(parsed)) throw new Error('values 必须是二维数组、对象数组（配合 columns）或它们的 JSON 字符串')
  if (parsed.length === 0) throw new Error('replace 的 values 不能为空')
  const columns = Array.isArray(config.columns) ? config.columns.filter((item): item is string => typeof item === 'string') : []
  const first = parsed[0]
  let rows: string[][]
  if (isPlainObject(first)) {
    if (columns.length === 0) throw new Error('values 为对象数组时必须提供 columns')
    rows = parsed.map((item) => {
      if (!isPlainObject(item)) throw new Error('values 为对象数组时每个元素都必须是对象')
      return columns.map((column) => stringifyWriteCell(item[column]))
    })
  } else if (Array.isArray(first)) {
    rows = parsed.map((item) => {
      if (!Array.isArray(item)) throw new Error('values 为二维数组时每一行都必须是数组')
      return item.map(stringifyWriteCell)
    })
  } else {
    rows = [parsed.map(stringifyWriteCell)]
  }
  const width = Math.max(...rows.map((row) => row.length))
  if (!Number.isFinite(width) || width <= 0) throw new Error('replace 的 values 不能为空')
  if (rows.some((row) => row.length === 0)) throw new Error('replace 的 values 不能包含空行')
  rows = rows.map((row) => (row.length < width ? [...row, ...Array<string>(width - row.length).fill('')] : row))
  const minRows = typeof config.min_rows === 'number' && Number.isFinite(config.min_rows) ? config.min_rows : 0
  const maxRows = typeof config.max_rows === 'number' && Number.isFinite(config.max_rows) ? config.max_rows : 0
  if (minRows > 0 && rows.length < minRows) throw new Error(`values 行数 ${rows.length} 小于 min_rows ${minRows}`)
  if (maxRows > 0 && rows.length > maxRows) throw new Error(`values 行数 ${rows.length} 超过 max_rows ${maxRows}`)
  return rows
}

interface WriteRegion {
  rows: string[][]
  width: number
  startRow: number
  startCol: number
  endRow: number
  endCol: number
  range: string
  /** True when last_col was used without an explicit range (extra old rows may need clearing). */
  lastColMode: boolean
}

function computeWriteRegion(config: SheetsConfig, rows: string[][]): WriteRegion {
  const dataWidth = rows[0]!.length
  const startRowDefault = typeof config.start_row === 'number' && Number.isFinite(config.start_row) ? Math.max(1, Math.floor(config.start_row)) : 1
  const rangeRaw = typeof config.range === 'string' ? config.range.trim() : ''
  const lastColRaw = typeof config.last_col === 'string' ? config.last_col.trim() : ''
  if (rangeRaw !== '') {
    const parsed = parseA1Range(rangeRaw)
    const rangeRows = parsed.endRow - parsed.startRow + 1
    const rangeCols = parsed.endCol - parsed.startCol + 1
    if (rows.length > rangeRows || dataWidth > rangeCols) {
      throw new Error(`values 尺寸（${rows.length} 行 × ${dataWidth} 列）超过 range ${rangeRaw} 的范围`)
    }
    const rect = rangeFromAnchor(parsed.startCol, parsed.startRow, rows.length, dataWidth)
    return {
      rows,
      width: dataWidth,
      startRow: parsed.startRow,
      startCol: parsed.startCol,
      endRow: rect.endRow,
      endCol: rect.endCol,
      range: formatA1(rect),
      lastColMode: false,
    }
  }
  let width = dataWidth
  let paddedRows = rows
  let lastColMode = false
  if (lastColRaw !== '') {
    const lastColIndex = columnToNumber(lastColRaw)
    if (dataWidth > lastColIndex) throw new Error(`values 列数 ${dataWidth} 超过 last_col ${lastColRaw} 指定的列数 ${lastColIndex}`)
    width = lastColIndex
    paddedRows = rows.map((row) => (row.length < width ? [...row, ...Array<string>(width - row.length).fill('')] : row))
    lastColMode = true
  }
  const rect = rangeFromAnchor(1, startRowDefault, paddedRows.length, width)
  return {
    rows: paddedRows,
    width,
    startRow: startRowDefault,
    startCol: 1,
    endRow: rect.endRow,
    endCol: rect.endCol,
    range: formatA1(rect),
    lastColMode,
  }
}

// ---------------------------------------------------------------------------
// Feishu API helpers
// ---------------------------------------------------------------------------

interface SheetRunContext {
  signal: AbortSignal
  logger: { info(message: string): void }
}

interface SheetInfo {
  sheetId: string
  title: string
  rowCount: number
  columnCount: number
}

interface MetainfoResult {
  sheets: SheetInfo[]
  rawSheets: Record<string, unknown>[]
}

async function fetchMetainfo(token: string, ctx: SheetRunContext): Promise<MetainfoResult> {
  const response = await feishuRequest<{ data?: { sheets?: unknown } }>({
    apiName: '获取表格元信息',
    method: 'GET',
    path: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(token)}/metainfo`,
    signal: ctx.signal,
  })
  const data = isPlainObject(response.data) ? response.data : {}
  const rawSheets = Array.isArray(data.sheets) ? data.sheets.filter((item): item is Record<string, unknown> => isPlainObject(item)) : []
  return { sheets: rawSheets.map(sheetInfoFromRaw), rawSheets }
}

function sheetInfoFromRaw(sheet: Record<string, unknown>): SheetInfo {
  const sheetId = sheet.sheet_id ?? sheet.sheetId ?? ''
  const title = sheet.title ?? sheet.sheet_name ?? sheet.sheetName ?? ''
  const rowCount = Number(sheet.row_count ?? sheet.rowCount ?? 0)
  const columnCount = Number(sheet.column_count ?? sheet.columnCount ?? 0)
  return {
    sheetId: typeof sheetId === 'string' ? sheetId : String(sheetId),
    title: typeof title === 'string' ? title : String(title),
    rowCount: Number.isFinite(rowCount) && rowCount > 0 ? Math.floor(rowCount) : 0,
    columnCount: Number.isFinite(columnCount) && columnCount > 0 ? Math.floor(columnCount) : 0,
  }
}

function findSheet(metainfo: MetainfoResult, sheetName: string): SheetInfo {
  const target = sheetName.trim()
  if (target === '') throw new Error('必须提供 sheet_name')
  const found = metainfo.sheets.find((info) => info.title === target)
  if (found) return found
  const available = metainfo.sheets.map((info) => info.title).filter((title) => title !== '')
  throw new Error(`未找到工作表 "${sheetName}"（可用: ${available.join('、') || '无'}）`)
}

function normalizeSheetOutput(info: SheetInfo): Record<string, unknown> {
  return { sheet_id: info.sheetId, title: info.title, row_count: info.rowCount, column_count: info.columnCount }
}

async function invokeSheetTool(
  kind: 'read' | 'write',
  toolName: string,
  input: Record<string, unknown>,
  options: { apiName: string; token: string; signal: AbortSignal },
): Promise<unknown> {
  const response = await feishuRequest<{ data?: { output?: unknown } }>({
    apiName: options.apiName,
    method: 'POST',
    path: `/open-apis/sheet_ai/v2/spreadsheets/${encodeURIComponent(options.token)}/tools/invoke_${kind}`,
    body: { tool_name: toolName, input: JSON.stringify(input) },
    signal: options.signal,
    idempotent: kind === 'read',
  })
  const raw = response?.data?.output
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error(`飞书 API ${options.apiName} 响应缺少 output`)
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(`飞书 API ${options.apiName} 返回的 output 不是合法 JSON: ${errorMessage(error)}`)
  }
}

async function readRangeRaw(token: string, sheetName: string, range: string, ctx: SheetRunContext): Promise<unknown[][]> {
  const output = await invokeSheetTool(
    'read',
    'get_cell_ranges',
    {
      excel_id: token,
      sheet_name: sheetName,
      ranges: [range],
      cell_limit: 1_000_000_000,
      max_chars: 50_000_000,
    },
    { apiName: '读取单元格', token, signal: ctx.signal },
  )
  const ranges = isPlainObject(output) && Array.isArray(output.ranges) ? output.ranges : []
  const first = ranges.length > 0 && isPlainObject(ranges[0]) ? ranges[0] : undefined
  if (!first || !Array.isArray(first.cells)) throw new Error('飞书 API 读取单元格 响应缺少 ranges[0].cells')
  return normalizeRowsFromCells(first.cells)
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

function readRangeForConfig(config: SheetsConfig, sheet: SheetInfo, forPreview = false): A1Range {
  const rangeRaw = typeof config.range === 'string' ? config.range.trim() : ''
  if (rangeRaw !== '') return parseA1Range(rangeRaw)
  const startRow = typeof config.start_row === 'number' && Number.isFinite(config.start_row) ? Math.max(1, Math.floor(config.start_row)) : 1
  const configuredEnd = typeof config.end_row === 'number' && Number.isFinite(config.end_row) && config.end_row > 0 ? Math.floor(config.end_row) : 0
  if (configuredEnd > 0 && configuredEnd < startRow) throw new Error(`end_row (${configuredEnd}) 不能小于 start_row (${startRow})`)
  const endRow = configuredEnd > 0 ? configuredEnd : Math.max(startRow, sheet.rowCount > 0 ? sheet.rowCount : startRow)
  const lastColRaw = typeof config.last_col === 'string' ? config.last_col.trim() : ''
  const lastCol = lastColRaw !== '' ? columnToNumber(lastColRaw) : Math.max(1, sheet.columnCount > 0 ? sheet.columnCount : 1)
  return rangeFromAnchor(1, startRow, endRow - startRow + 1, lastCol)
}

async function readOp(config: SheetsConfig, token: string, ctx: SheetRunContext): Promise<SheetsOutput> {
  const metainfo = await fetchMetainfo(token, ctx)
  const sheet = findSheet(metainfo, config.sheet_name ?? '')
  const range = readRangeForConfig(config, sheet)
  const raw = await readRangeRaw(token, sheet.title, formatA1(range), ctx)
  const rows = trimTrailingEmptyRows(raw)
  if (config.output_format === 'table') {
    if (rows.length === 0) return { rows: [], columns: [], rowcount: 0, sheet_id: sheet.sheetId }
    const columns = (rows[0] ?? []).map((cell) => String(cell ?? '').trim())
    while (columns.length > 0 && columns[columns.length - 1] === '') columns.pop()
    if (columns.length === 0 || columns.some((name) => name === '')) {
      throw new Error('output_format=table 时首行必须是表头，且每个列名都不能为空')
    }
    if (new Set(columns).size !== columns.length) {
      throw new Error('output_format=table 时首行表头列名不能重复')
    }
    const objects = rows.slice(1).map((row) => {
      const item: Record<string, string> = {}
      for (let index = 0; index < columns.length; index += 1) item[columns[index]!] = row[index] === undefined || row[index] === null ? '' : String(row[index])
      return item
    })
    ctx.logger.info(`读取工作表 "${sheet.title}" 范围 ${formatA1(range)}，得到 ${objects.length} 行（table 模式，列: ${columns.join(', ')}）`)
    return { rows: objects, columns, rowcount: objects.length, sheet_id: sheet.sheetId }
  }
  ctx.logger.info(`读取工作表 "${sheet.title}" 范围 ${formatA1(range)}，得到 ${rows.length} 行`)
  return { rows, rowcount: rows.length, sheet_id: sheet.sheetId }
}

async function metainfoOp(config: SheetsConfig, token: string, ctx: SheetRunContext): Promise<SheetsOutput> {
  const metainfo = await fetchMetainfo(token, ctx)
  const sheetName = (config.sheet_name ?? '').trim()
  // Old get_metainfo behaviour: normalize every sheet to
  // {sheet_id,title,row_count,column_count}; without sheet_name select the first sheet.
  const selected = sheetName === '' ? metainfo.sheets[0] : findSheet(metainfo, sheetName)
  return {
    sheets: metainfo.sheets.map(normalizeSheetOutput),
    sheet_id: selected ? selected.sheetId : '',
    row_count: selected ? selected.rowCount : 0,
    column_count: selected ? selected.columnCount : 0,
  }
}

function computeClearRangeLocal(config: SheetsConfig): A1Range {
  const rangeRaw = typeof config.range === 'string' ? config.range.trim() : ''
  if (rangeRaw !== '') return parseA1Range(rangeRaw)
  const lastColRaw = typeof config.last_col === 'string' ? config.last_col.trim() : ''
  if (lastColRaw === '') throw new Error('clear 自动范围需要提供 last_col（或显式 range）')
  const lastCol = columnToNumber(lastColRaw)
  const startRow = typeof config.start_row === 'number' && Number.isFinite(config.start_row) ? Math.max(1, Math.floor(config.start_row)) : 1
  const configuredEnd = typeof config.end_row === 'number' && Number.isFinite(config.end_row) && config.end_row > 0 ? Math.floor(config.end_row) : 0
  if (configuredEnd > 0 && configuredEnd < startRow) throw new Error(`end_row (${configuredEnd}) 不能小于 start_row (${startRow})`)
  const endRow = configuredEnd > 0 ? configuredEnd : startRow
  return rangeFromAnchor(1, startRow, endRow - startRow + 1, lastCol)
}

async function clearReal(config: SheetsConfig, token: string, ctx: SheetRunContext): Promise<SheetsOutput> {
  const metainfo = await fetchMetainfo(token, ctx)
  const sheet = findSheet(metainfo, config.sheet_name ?? '')
  let range: A1Range
  if (typeof config.range === 'string' && config.range.trim() !== '') {
    range = parseA1Range(config.range)
  } else {
    const lastColRaw = typeof config.last_col === 'string' ? config.last_col.trim() : ''
    if (lastColRaw === '') throw new Error('clear 自动范围需要提供 last_col（或显式 range）')
    const lastCol = columnToNumber(lastColRaw)
    const startRow = typeof config.start_row === 'number' && Number.isFinite(config.start_row) ? Math.max(1, Math.floor(config.start_row)) : 1
    const configuredEnd = typeof config.end_row === 'number' && Number.isFinite(config.end_row) && config.end_row > 0 ? Math.floor(config.end_row) : 0
    if (configuredEnd > 0 && configuredEnd < startRow) throw new Error(`end_row (${configuredEnd}) 不能小于 start_row (${startRow})`)
    const endRow = configuredEnd > 0 ? configuredEnd : Math.max(startRow, sheet.rowCount > 0 ? sheet.rowCount : startRow)
    range = rangeFromAnchor(1, startRow, endRow - startRow + 1, lastCol)
  }
  const rangeText = formatA1(range)
  await invokeSheetTool(
    'write',
    'clear_cell_range',
    { clear_type: 'contents', excel_id: token, sheet_name: sheet.title, range: rangeText },
    { apiName: '清除单元格', token, signal: ctx.signal },
  )
  ctx.logger.info(`已清除工作表 "${sheet.title}" 范围 ${rangeText}`)
  return { cleared_range: rangeText, sheet_id: sheet.sheetId }
}

interface FilterCandidate {
  filter: Record<string, unknown>
  sheetId?: string
}

function extractFilterObjects(output: unknown): FilterCandidate[] {
  const collected: FilterCandidate[] = []
  const seen = new Map<Record<string, unknown>, Set<string>>()
  const sheetIdOf = (value: Record<string, unknown>): string | undefined => {
    if (typeof value.sheet_id === 'string' && value.sheet_id !== '') return value.sheet_id
    if (typeof value.sheetId === 'string' && value.sheetId !== '') return value.sheetId
    return undefined
  }
  const push = (filter: Record<string, unknown>, inheritedSheetId: string | undefined): void => {
    const sheetId = sheetIdOf(filter) ?? inheritedSheetId
    const keySet = seen.get(filter) ?? new Set<string>()
    const key = sheetId ?? ''
    if (keySet.has(key)) return
    keySet.add(key)
    seen.set(filter, keySet)
    collected.push({ filter, sheetId })
  }
  const visit = (value: unknown, inheritedSheetId?: string): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, inheritedSheetId)
      return
    }
    if (!isPlainObject(value)) return
    const ownSheetId = sheetIdOf(value) ?? inheritedSheetId
    if (Array.isArray(value.filters)) {
      for (const item of value.filters) {
        if (isPlainObject(item)) push(item, ownSheetId)
      }
      return
    }
    for (const key of ['sheets', 'filter_objects', 'items', 'objects']) {
      if (Array.isArray(value[key])) {
        visit(value[key], ownSheetId)
        return
      }
    }
    if (isPlainObject(value.filter)) {
      push(value.filter, ownSheetId)
      return
    }
    if ('filter_id' in value || 'filterId' in value || 'range' in value || 'properties' in value || 'details' in value || 'rules' in value) {
      push(value, ownSheetId)
    }
  }
  visit(output, undefined)
  return collected
}

async function syncFilterRange(
  token: string,
  sheet: SheetInfo,
  region: Pick<WriteRegion, 'endCol' | 'endRow'>,
  ctx: SheetRunContext,
): Promise<void> {
  const output = await invokeSheetTool(
    'read',
    'get_filter_objects',
    { excel_id: token, sheet_id: sheet.sheetId },
    { apiName: '获取筛选信息', token, signal: ctx.signal },
  )
  const candidates = extractFilterObjects(output)
  const ownCandidates = candidates.filter(
    (candidate) =>
      candidate.sheetId === sheet.sheetId ||
      candidate.filter.filter_id === sheet.sheetId ||
      candidate.filter.filterId === sheet.sheetId,
  )
  const filter =
    ownCandidates.find((candidate) => candidate.filter.filter_id === sheet.sheetId || candidate.filter.filterId === sheet.sheetId)?.filter ??
    ownCandidates[0]?.filter
  if (!filter) {
    ctx.logger.info(`工作表 "${sheet.title}" 没有筛选或未找到属于当前工作表的筛选，跳过 sync_filter_range`)
    return
  }
  const details = isPlainObject(filter.details) ? filter.details : {}
  const existingProperties = isPlainObject(filter.properties) ? filter.properties : {}
  let rules: unknown[] | null = null
  if (Array.isArray(details.rules)) rules = details.rules
  else if (Array.isArray(existingProperties.rules)) rules = existingProperties.rules
  else if (Array.isArray(filter.rules)) rules = filter.rules
  if (rules === null) {
    ctx.logger.info(`工作表 "${sheet.title}" 的筛选对象缺少 rules，跳过 sync_filter_range（避免覆盖筛选规则）`)
    return
  }
  let startCol = 1
  let startRow = 1
  const existingRange = [existingProperties.range, details.range, filter.range].find(
    (value): value is string => typeof value === 'string' && value.trim() !== '',
  )
  if (existingRange !== undefined) {
    try {
      const existing = parseA1Range(existingRange)
      startCol = existing.startCol
      startRow = existing.startRow
    } catch {
      // Keep defaults when the existing range cannot be parsed.
    }
  }
  const newRange = formatA1({ startCol, startRow, endCol: region.endCol, endRow: region.endRow })
  const properties = { range: newRange, rules }
  const filterId = filter.filter_id ?? filter.filterId ?? sheet.sheetId
  await invokeSheetTool(
    'write',
    'manage_filter_object',
    {
      operation: 'update',
      excel_id: token,
      sheet_id: sheet.sheetId,
      filter_id: filterId,
      properties,
    },
    { apiName: '更新筛选范围', token, signal: ctx.signal },
  )
  ctx.logger.info(`已同步筛选范围到 ${newRange}`)
}

async function replaceReal(config: SheetsConfig, token: string, ctx: SheetRunContext): Promise<SheetsOutput> {
  const rows = prepareWriteRows(config)
  const region = computeWriteRegion(config, rows)
  const metainfo = await fetchMetainfo(token, ctx)
  const sheet = findSheet(metainfo, config.sheet_name ?? '')
  const skipIfSame = config.skip_if_same !== false
  const needsOldRead = skipIfSame || region.lastColMode

  let clearRangeText: string | null = null
  if (needsOldRead) {
    let scanEndRow = region.endRow
    if (region.lastColMode) {
      // Old behaviour: last_col mode always scans to the sheet's row_count so
      // stale trailing rows are found and cleared regardless of end_row.
      scanEndRow = Math.max(region.endRow, sheet.rowCount > 0 ? sheet.rowCount : region.endRow)
    }
    const scanRange = formatA1({
      startCol: region.startCol,
      startRow: region.startRow,
      endCol: region.endCol,
      endRow: scanEndRow,
    })
    const oldRaw = await readRangeRaw(token, sheet.title, scanRange, ctx)
    const oldTrimmed = trimTrailingEmptyRows(oldRaw)
    if (skipIfSame) {
      const oldComparable = rowsToComparableString(oldTrimmed).map((row) => {
        if (row.length >= region.width) return row.slice(0, region.width)
        return [...row, ...Array<string>(region.width - row.length).fill('')]
      })
      const same =
        oldTrimmed.length === region.rows.length &&
        oldComparable.length === region.rows.length &&
        oldComparable.every((row, rowIndex) => row.every((cell, colIndex) => cell === region.rows[rowIndex]![colIndex]))
      if (same) {
        if (config.sync_filter_range === true) {
          ctx.logger.info(`新数据与旧区域 ${region.range} 相同，skip_if_same 跳过写入；按配置继续同步筛选范围`)
          await syncFilterRange(token, sheet, region, ctx)
        } else {
          ctx.logger.info(`新数据与旧区域 ${region.range} 相同，skip_if_same 跳过写入`)
        }
        return { changed: false, rows_written: 0, rowcount: rows.length, range: region.range, sheet_id: sheet.sheetId }
      }
    }
    if (region.lastColMode && oldTrimmed.length > rows.length) {
      const oldLastRow = region.startRow + oldTrimmed.length - 1
      if (oldLastRow > region.endRow) {
        clearRangeText = formatA1({
          startCol: region.startCol,
          startRow: region.endRow + 1,
          endCol: region.endCol,
          endRow: oldLastRow,
        })
      }
    }
  }

  if (clearRangeText !== null) {
    await invokeSheetTool(
      'write',
      'clear_cell_range',
      { clear_type: 'contents', excel_id: token, sheet_name: sheet.title, range: clearRangeText },
      { apiName: '清除多余旧行', token, signal: ctx.signal },
    )
    ctx.logger.info(`last_col 模式：先清除多余旧行范围 ${clearRangeText}`)
  }
  await invokeSheetTool(
    'write',
    'set_cell_range',
    {
      excel_id: token,
      sheet_name: sheet.title,
      range: region.range,
      // Old sheet_ai contract: each cell is {"value": v}, empty cells are {} (never null).
      cells: region.rows.map((row) => row.map((cell) => (cell === '' ? {} : { value: cell }))),
    },
    { apiName: '写入单元格', token, signal: ctx.signal },
  )
  ctx.logger.info(`写入工作表 "${sheet.title}" 范围 ${region.range}（${rows.length} 行）`)
  if (config.sync_filter_range === true) {
    await syncFilterRange(token, sheet, region, ctx)
  }
  return { changed: true, rows_written: rows.length, rowcount: rows.length, range: region.range, sheet_id: sheet.sheetId }
}

function replacePreview(config: SheetsConfig, ctx: SheetRunContext): SheetsOutput {
  const rows = prepareWriteRows(config)
  const region = computeWriteRegion(config, rows)
  const preview = {
    op: 'replace',
    spreadsheet_token: config.spreadsheet_token,
    sheet_name: config.sheet_name ?? '',
    range: region.range,
    rows: region.rows,
    rowcount: rows.length,
    skip_if_same: config.skip_if_same !== false,
    sync_filter_range: config.sync_filter_range === true,
    min_rows: config.min_rows ?? 0,
    max_rows: config.max_rows ?? 0,
  }
  ctx.logger.info(`[dryRun] op=replace 仅预览，不写入飞书表格（range=${region.range}，rowcount=${rows.length}）`)
  return {
    skipped: true,
    changed: false,
    rows_written: 0,
    rowcount: rows.length,
    range: region.range,
    sheet_id: '',
    preview,
  }
}

function clearPreview(config: SheetsConfig, ctx: SheetRunContext): SheetsOutput {
  const range = computeClearRangeLocal(config)
  const rangeText = formatA1(range)
  const preview = {
    op: 'clear',
    spreadsheet_token: config.spreadsheet_token,
    sheet_name: config.sheet_name ?? '',
    range: rangeText,
    last_col: config.last_col ?? '',
    start_row: config.start_row ?? 1,
    end_row: config.end_row ?? 0,
  }
  ctx.logger.info(`[dryRun] op=clear 仅预览，不写入飞书表格（range=${rangeText}）`)
  return { skipped: true, cleared_range: rangeText, sheet_id: '', preview }
}

// ---------------------------------------------------------------------------
// Node definition
// ---------------------------------------------------------------------------

export const sheetsNode: NodeDefinition<SheetsConfig, SheetsOutput> = {
  code: 'feishu.sheets',
  category: CATEGORY,
  displayName: '飞书电子表格',
  description: '读写飞书电子表格：获取元信息（metainfo）、读取区域（read）、批量替换（replace）、清除区域（clear）；测试通道读取真实只读，替换与清除只预览不写入',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputsFromConfig: sheetsOutputsFromConfig,
  sideEffects: true,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '飞书电子表格配置',
    required: ['spreadsheet_token'],
    properties: {
      spreadsheet_token: {
        type: 'string',
        minLength: 1,
        title: '电子表格 token',
        description: '飞书电子表格的 spreadsheet_token（shtcn 开头）',
        'x-help': '电子表格链接中 shtcn 开头的段。',
        placeholder: 'shtcnxxxxxxxx',
      },
      sheet_name: {
        type: 'string',
        default: '',
        title: '工作表名称',
        description: '目标工作表的标题（sheet_name/title）；除 metainfo 外必填。metainfo 省略时按旧行为返回第一个工作表的信息',
        'x-help': '工作表底部标签名（如 Sheet1）；除 metainfo 外必填。',
        placeholder: 'Sheet1',
      },
      op: {
        type: 'string',
        enum: ['read', 'replace', 'clear', 'metainfo'],
        default: 'read',
        title: '操作',
        description: 'read（默认）读取区域；replace 批量替换写入；clear 清除区域内容；metainfo 获取表格与工作表元信息',
        'x-help': 'read=读取、replace=覆盖写入、clear=清除内容、metainfo=取元信息。',
      },
      output_format: {
        type: 'string',
        enum: ['matrix', 'table'],
        default: 'matrix',
        title: '读取输出格式',
        description: '仅 op=read 生效：matrix（默认）返回二维数组 rows；table 把首行作为表头（剔除尾部全空表头列），返回对象数组 rows、columns 表头与 rowcount，可直接交给 feishu.bitable_write 的 rows',
        'x-help': 'read 时选 matrix=二维数组，或 table=首行表头+对象数组。',
      },
      start_row: {
        type: 'number',
        minimum: 1,
        default: 1,
        title: '起始行',
        description: '自动范围时的起始行（1 起始，默认 1）',
        'x-help': '自动范围的起始行，从 1 开始；默认 1。',
      },
      last_col: {
        type: 'string',
        default: '',
        title: '结束列',
        description: '自动范围的最后一列字母（如 A、F、AA）。replace 使用 last_col 时按其列宽补空串，并始终扫描到工作表 row_count 以清除多余旧行；clear 自动范围必须提供 last_col',
        'x-help': '自动范围的结束列，如 F 或 AA；clear 自动范围必填。',
      },
      end_row: {
        type: 'number',
        minimum: 0,
        default: 0,
        title: '结束行',
        description: '自动范围的结束行；0 表示自动（read/clear 取工作表 row_count，replace 取写入末行）',
        'x-help': '自动范围的结束行；0 表示自动取最后一行。',
      },
      range: {
        type: 'string',
        default: '',
        title: '显式范围',
        description: '可选的 A1 范围（如 A1:F10，可带 Sheet! 前缀），优先级高于 start_row/last_col/end_row 自动范围；replace 时数据必须能放进该范围',
        'x-help': '可选：直接填 A1 范围，如 A1:F10 或 Sheet1!A1:F10；优先于自动范围。',
        placeholder: 'A1:F10',
      },
      values: {
        default: [],
        title: '写入数据',
        description: 'replace 的数据：二维数组、对象数组（配合 columns 取列转字符串）或它们的 JSON 字符串；运行器已对配置做模板插值',
        'x-help': '替换写入的数据：二维数组，或对象数组（需同时填列名）。',
      },
      columns: {
        type: 'array',
        items: { type: 'string' },
        default: [],
        title: '对象列顺序',
        description: 'values 为对象数组时按此列名顺序取值写入；每行缺失字段写为空串',
        'x-help': '对象数组按这些列名顺序写入，如 ["姓名","分数"]。',
      },
      skip_if_same: {
        type: 'boolean',
        default: true,
        title: '相同则跳过',
        description: 'replace 时先读取旧区域并按字符串比较（忽略尾部空行）；相同则不写入并返回 changed=false、rows_written=0',
        'x-help': '替换时目标区域内容相同则跳过写入。',
      },
      sync_filter_range: {
        type: 'boolean',
        default: false,
        title: '同步筛选范围',
        description: 'replace 写入成功后（skip_if_same 跳过写入时也执行）读取工作表筛选（get_filter_objects 返回的 sheets[].filters[]，只选取属于当前 sheet 的筛选），再用 manage_filter_object 的 properties:{range, rules} 更新范围并原样保留 rules；找不到筛选或 rules 缺失则跳过',
        'x-help': '替换后自动调整筛选范围并保留筛选规则。',
      },
      min_rows: {
        type: 'number',
        minimum: 0,
        default: 0,
        title: '最少行数',
        description: 'replace 数据行数下限（0 表示不限制）；不足则校验/执行失败',
        'x-help': '最少写入行数；不足则拒绝写入，0 表示不限制。',
      },
      max_rows: {
        type: 'number',
        minimum: 0,
        default: 0,
        title: '最多行数',
        description: 'replace 数据行数上限（0 表示不限制）；超过则校验/执行失败；min_rows 不得大于 max_rows',
        'x-help': '最多写入行数；超出则拒绝写入，0 表示不限制。',
      },
    },
  },
  docs: [
    '## 飞书电子表格（feishu.sheets）',
    '',
    '读写飞书电子表格。使用 Node.js 内置 `fetch` 直接调用飞书开放平台与表格 AI 网关工具，不依赖第三方 SDK。',
    '',
    '### 凭据（环境变量）',
    '- `EPS_FEISHU_APP_ID`、`EPS_FEISHU_APP_SECRET`：飞书自建应用凭据，缺任一时调用报清晰错误（replace/clear 的测试通道预览为本地预览，不读取凭据）。',
    '- `EPS_FEISHU_BASE_URL`：可选，默认 `https://open.feishu.cn`。',
    '- `tenant_access_token` 在进程内按应用缓存（有效期提前 60 秒刷新，最小 1 秒）。',
    '',
    '### 配置',
    '- `spreadsheet_token`（必填）：电子表格 token。',
    '- `sheet_name`：工作表标题；除 `metainfo` 外必填（用于解析 `sheet_id` 与行列数）。',
    '- `op`：`read`（默认）/`replace`/`clear`/`metainfo`。',
    '- `start_row`（默认 1）、`last_col`（默认空）、`end_row`（默认 0）、`range`（默认空）：A1 范围与自动范围设置。显式 `range` 优先级最高；自动范围从 `start_row` 到 `end_row`（0 表示自动），列为 A 到 `last_col`（read 未给时为工作表全部列）。',
    '- `values`：replace 的数据，支持二维数组、对象数组 + `columns`（按列名顺序取值）或它们的 JSON 字符串；单元格转字符串规则：null/undefined→空串、字符串原样、布尔→"true"/"false"、数字→字符串、对象/数组→JSON 字符串。各行列数不一致时按最大列数补空串。',
    '- `columns`：对象数组的列顺序。',
    '- `skip_if_same`（默认 true）、`sync_filter_range`（默认 false）、`min_rows`（默认 0）、`max_rows`（默认 0）。',
    '',
    '### 输出（按 op）',
    '- `read`：默认 `{ rows, rowcount, sheet_id }`，`rows` 为二维数组（bool→"1"/"0"，null→""，数字保持数字），去除尾部全空行；`rowcount` 为去除后的行数。`output_format=table` 时首行作为表头（剔除尾部全空列；中间空白列名与重复列名报错），返回 `{ rows, columns, rowcount, sheet_id }`，`rows` 为对象数组、`columns` 为表头列表、`rowcount` 为数据行数（不含表头），超出表头宽度的数据列忽略。',
    '- `replace`：`{ changed, rows_written, rowcount, range, sheet_id }`；`rowcount` 为 values 的行数；写入时 `rows_written=rowcount`，跳过时 `changed=false、rows_written=0`。',
    '- `clear`：`{ cleared_range, sheet_id }`。',
    '- `metainfo`：`{ sheets, sheet_id, row_count, column_count }`；`sheets` 归一化为 `{ sheet_id, title, row_count, column_count }` 列表（由接口的 `sheetId`/`title`/`rowCount`/`columnCount` 映射）。指定 `sheet_name` 时返回该表信息；未指定时按旧行为取第一个工作表（无工作表时 `sheet_id=""`、行列数为 0）。',
    '',
    '### 调用的飞书 API',
    '- 元信息：`GET /open-apis/sheets/v2/spreadsheets/{spreadsheet_token}/metainfo`。',
    '- 表格 AI 网关：`POST /open-apis/sheet_ai/v2/spreadsheets/{spreadsheet_token}/tools/invoke_read` 或 `.../tools/invoke_write`，body 为 `{ tool_name, input: JSON.stringify({ excel_id, sheet_name, ... }) }`；响应 `data.output` 为 JSON 字符串。',
    '  - `get_cell_ranges`（invoke_read）：`{ excel_id, sheet_name, ranges: ["A1:F10"], cell_limit: 1000000000, max_chars: 50000000 }`，解析 `ranges[0].cells`（单元格可为原始值或 `{ value }`；bool→"1"/"0"，null→""）。',
    '  - `set_cell_range`（invoke_write）：`{ excel_id, sheet_name, range, cells }`，每个单元格为 `{"value": "字符串"}`，空单元格为 `{}`（不传原始二维数组，也不传 null）。',
    '  - `clear_cell_range`（invoke_write）：`{ clear_type: "contents", excel_id, sheet_name, range }`。',
    '  - `get_filter_objects`（invoke_read）：`{ excel_id, sheet_id }`，响应 `data.output` 形如 `{ sheets: [{ sheet_id, filters: [{ filter_id, details: { rules } }] }] }`（同时兼容顶层 `filters` 等形状）。`manage_filter_object`（invoke_write）：`{ operation: "update", excel_id, sheet_id, filter_id, properties: { range, rules } }`；保留筛选对象的 sheet 归属，只选取属于当前 sheet 的筛选（`filter_id == sheet_id` 优先，其次同 sheet_id），找不到则跳过；`filter_id` 取自筛选对象（缺省用 sheet_id）；`rules` 取自 `details.rules`/`properties.rules`/`rules`，三者都不是数组时跳过更新以免清空规则。',
    '',
    '### 各操作语义',
    '- `metainfo`：读取并将工作表归一化为 `{ sheet_id, title, row_count, column_count }` 返回；未指定 `sheet_name` 时取第一个工作表。',
    '- `read`：按显式 `range` 或自动范围调用 `get_cell_ranges`，去掉尾部全空行后返回。',
    '- `replace`：先用 `skip_if_same`（默认开启）读取旧区域并按字符串比较（忽略尾部空行）；相同则跳过写入（`sync_filter_range=true` 时仍会同步筛选范围）。写入区域由 `range` 或 `start_row`/`last_col`/数据尺寸决定；使用 `last_col` 时按该列宽补空串，且无论 `end_row` 都扫描到工作表 `row_count`，若旧数据在写入区域下方还有非空行，会先调用 `clear_cell_range` 清除多余旧行再调用 `set_cell_range` 写入。`min_rows`/`max_rows` 大于 0 时限制数据行数。`sync_filter_range=true` 时（写入成功后或 skip_if_same 命中后），读取当前 sheet 的筛选（找不到则跳过；rules 缺失则跳过），把 `properties:{range, rules}` 传给 `manage_filter_object`（`rules` 原样保留；范围起点沿用旧筛选起点、终点更新到本次写入区域末尾）。',
    '- `clear`：显式 `range` 优先；否则必须提供 `last_col`，从 `start_row` 清到 `end_row`（0 表示工作表 `row_count`），按内容清除（`clear_type: "contents"`）。',
    '',
    '### 测试通道',
    '- `read` / `metainfo`：测试通道真实执行只读请求（需要凭据），返回真实输出。',
    '- `replace` / `clear`：测试通道只做本地预览，不发起任何网络请求、不读取凭据、不写入；输出包含 `skipped: true`、`preview`（本地方案）以及对应旧字段（`replace`: `changed=false, rows_written=0, rowcount, range, sheet_id=""`；`clear`: `cleared_range, sheet_id=""`）。`clear` 的自动范围在预览中结束行为 `end_row`（0 时取 `start_row`），真实运行时 `end_row=0` 取工作表 `row_count`。',
    '',
    '### 错误与限制',
    '- 凭据缺失、网络错误、超时、取消、非 2xx 响应、响应 `code != 0`、缺少 `output`/`ranges[0].cells` 都会使节点失败；错误信息包含 API 名、code、msg、log_id，不包含 app secret 或 access token。',
    '- 仅支持按工作表标题（`sheet_name`）定位工作表；读取/写入范围为单个连续矩形区域；不处理合并单元格、公式计算或样式。',
  ].join('\n'),
  validate(config, ctx) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => {
      issues.push({
        level: 'error',
        code: 'invalid-sheets-config',
        message,
        nodeKey: ctx.nodeKey,
        scope: 'node',
        ...(field ? { field } : {}),
      })
    }
    if (typeof config.spreadsheet_token !== 'string' || config.spreadsheet_token.trim() === '') {
      push('spreadsheet_token 必须是非空字符串', 'spreadsheet_token')
    }
    const op: SheetsOp = config.op ?? 'read'
    if (op !== 'metainfo') {
      if (typeof config.sheet_name !== 'string' || config.sheet_name.trim() === '') {
        push(`op=${op} 时必须提供非空的 sheet_name`, 'sheet_name')
      }
    }
    const minRows = config.min_rows ?? 0
    const maxRows = config.max_rows ?? 0
    if (typeof minRows !== 'number' || !Number.isFinite(minRows) || minRows < 0) push('min_rows 必须是非负数字', 'min_rows')
    if (typeof maxRows !== 'number' || !Number.isFinite(maxRows) || maxRows < 0) push('max_rows 必须是非负数字', 'max_rows')
    if (typeof minRows === 'number' && typeof maxRows === 'number' && maxRows > 0 && minRows > maxRows) {
      push(`min_rows (${minRows}) 不能大于 max_rows (${maxRows})`, 'min_rows')
    }
    if (config.output_format !== undefined && config.output_format !== 'matrix' && config.output_format !== 'table') {
      push('output_format 只支持 matrix 或 table', 'output_format')
    }
    if (typeof config.last_col === 'string' && config.last_col.trim() !== '') {
      try {
        columnToNumber(config.last_col)
      } catch (error) {
        push(errorMessage(error), 'last_col')
      }
    }
    if (typeof config.range === 'string' && config.range.trim() !== '') {
      try {
        parseA1Range(config.range)
      } catch (error) {
        push(errorMessage(error), 'range')
      }
    }
    if (config.values !== undefined && typeof config.values !== 'string' && !Array.isArray(config.values)) {
      push('values 必须是数组或 JSON 字符串', 'values')
    }
    if (config.columns !== undefined && (!Array.isArray(config.columns) || config.columns.some((item) => typeof item !== 'string'))) {
      push('columns 必须是字符串数组', 'columns')
    }
    return issues
  },
  async dryRun(config, ctx): Promise<DryRunResult> {
    const logs: string[] = []
    const op: SheetsOp = config.op ?? 'read'
    const token = typeof config.spreadsheet_token === 'string' ? config.spreadsheet_token.trim() : ''
    if (token === '') return { ok: false, message: 'spreadsheet_token 不能为空', logs }
    try {
      if (op === 'metainfo') {
        logs.push('[dryRun] op=metainfo 执行只读元信息请求')
        const output = await metainfoOp(config, token, ctx)
        return { ok: true, output, preview: output, logs }
      }
      if (op === 'read') {
        logs.push('[dryRun] op=read 执行只读区域读取')
        const output = await readOp(config, token, ctx)
        return { ok: true, output, preview: output, logs }
      }
      if (op === 'replace') {
        const output = replacePreview(config, ctx)
        return { ok: true, output, preview: output.preview, logs }
      }
      if (op === 'clear') {
        const output = clearPreview(config, ctx)
        return { ok: true, output, preview: output.preview, logs }
      }
      return { ok: false, message: `不支持的 op: ${String(config.op)}`, logs }
    } catch (error) {
      const message = errorMessage(error)
      logs.push(`[dryRun] 执行失败: ${message}`)
      return { ok: false, message, logs }
    }
  },
  async execute(input, ctx): Promise<SheetsOutput> {
    const config = input.config ?? ({} as SheetsConfig)
    const token = typeof config.spreadsheet_token === 'string' ? config.spreadsheet_token.trim() : ''
    if (token === '') throw new Error('feishu.sheets 需要非空的 spreadsheet_token')
    const op: SheetsOp = config.op ?? 'read'
    if (op === 'metainfo') return await metainfoOp(config, token, ctx)
    if (op === 'read') return await readOp(config, token, ctx)
    if (op === 'replace') return await replaceReal(config, token, ctx)
    if (op === 'clear') return await clearReal(config, token, ctx)
    throw new Error(`不支持的 op: ${String(config.op)}`)
  },
}
