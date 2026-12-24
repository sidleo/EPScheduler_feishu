import type { DryRunResult, Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { feishuRequest } from './client.js'
import { errorMessage, isPlainObject } from './util.js'

export interface BitableWriteConfig {
  rows: unknown
  app_token: string
  table_id: string
  write_mode?: 'full' | 'incremental'
  update_keys?: string[]
  sort_field?: string
  sort_desc?: boolean
  expect_rows?: number
  min_rows?: number
  max_rows?: number
  preview_limit?: number
  timezone?: string
  allow_empty?: boolean
}

export interface BitableWriteOutput {
  written_count: number
  deleted_count: number
  rows_affected: number
  table_id: string
  app_token: string
  write_mode: 'full' | 'incremental'
}

export interface BitableRecord {
  record_id: string
  fields: Record<string, unknown>
}

export type FieldTypeMap = Record<string, number>

const READONLY_FIELD_TYPES = new Set([18, 19, 20, 21, 22, 23, 1001, 1002, 1003, 1004, 1005])
export const DELETE_CHUNK_SIZE = 500
export const CREATE_CHUNK_SIZE = 500

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format()
    return true
  } catch {
    return false
  }
}

function defaultTimeZone(): string {
  return process.env.EPS_TIMEZONE || 'Asia/Shanghai'
}

function resolveTimeZone(configured?: string): string {
  return typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : defaultTimeZone()
}

function zonedParts(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const out: Record<string, number> = {}
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') out[part.type] = Number(part.value)
  }
  return { year: out.year!, month: out.month!, day: out.day!, hour: out.hour!, minute: out.minute!, second: out.second! }
}

function zonedTimestamp(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timeZone: string,
): number | null {
  if (!isValidTimeZone(timeZone)) return null
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second, ms)
  let timestamp = utcGuess
  for (let pass = 0; pass < 3; pass += 1) {
    const parts = zonedParts(utcGuess, timeZone)
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, ms)
    timestamp = utcGuess - (asUtc - utcGuess)
  }
  const check = zonedParts(timestamp, timeZone)
  if (
    check.year !== year ||
    check.month !== month ||
    check.day !== day ||
    check.hour !== hour ||
    check.minute !== minute ||
    check.second !== second
  ) {
    return null
  }
  return timestamp
}

function validWallParts(year: number, month: number, day: number, hour: number, minute: number, second: number): boolean {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) return false
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day &&
    probe.getUTCHours() === hour &&
    probe.getUTCMinutes() === minute &&
    probe.getUTCSeconds() === second
  )
}

function fractionToMs(frac: string): number {
  if (frac === '') return 0
  return Number((frac + '000').slice(0, 3))
}

function compactDateParts(text: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } | null {
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(text)
  if (m) return { year: +m[1]!, month: +m[2]!, day: +m[3]!, hour: 0, minute: 0, second: 0 }
  m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(text)
  if (m) return { year: +m[1]!, month: +m[2]!, day: +m[3]!, hour: +m[4]!, minute: +m[5]!, second: 0 }
  m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(text)
  if (m) return { year: +m[1]!, month: +m[2]!, day: +m[3]!, hour: +m[4]!, minute: +m[5]!, second: +m[6]! }
  return null
}

function explicitOffsetTimestamp(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  offsetText: string,
): number | null {
  if (!validWallParts(year, month, day, hour, minute, second)) return null
  let offsetMinutes = 0
  if (offsetText !== 'Z' && offsetText !== 'z') {
    const m = /^([+-])(\d{2}):?(\d{2})$/.exec(offsetText)
    if (!m) return null
    const hours = +m[2]!
    const minutes = +m[3]!
    if (hours > 23 || minutes > 59) return null
    offsetMinutes = (m[1] === '-' ? -1 : 1) * (hours * 60 + minutes)
  }
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, ms)
  return wallAsUtc - offsetMinutes * 60_000
}

/** Convert an OLAP/string date value to a millisecond timestamp in the given IANA timezone. */
export function toTimestamp(value: unknown, timeZone: string = defaultTimeZone()): number | null {
  if (value === null || value === undefined || typeof value === 'boolean') return null
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    if (Number.isInteger(value)) {
      const digits = String(Math.abs(value))
      if (digits.length === 8 || digits.length === 12 || digits.length === 14) {
        if (value < 0) return null
        const parts = compactDateParts(digits)
        if (parts === null) return null
        return zonedTimestamp(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second, 0, timeZone)
      }
    }
    if (value >= 1e12) return Math.trunc(value)
    if (value >= 1e9) return Math.trunc(value * 1000)
    return null
  }
  const text = String(value).trim()
  if (text === '') return null
  const fixed = (y: number, m: number, d: number) => zonedTimestamp(y, m, d, 0, 0, 0, 0, timeZone)
  const full = (y: number, m: number, d: number, hh: number, mi: number, ss: number, frac = '') => {
    return zonedTimestamp(y, m, d, hh, mi, ss, fractionToMs(frac), timeZone)
  }
  if (/^\d{8}$/.test(text) || /^\d{12}$/.test(text) || /^\d{14}$/.test(text)) {
    const parts = compactDateParts(text)
    return parts === null ? null : full(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second)
  }
  // ISO 8601 with an explicit timezone (Z or ±HH:MM/±HHMM) is an absolute instant.
  let m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,9}))?(Z|z|[+-]\d{2}:?\d{2})$/.exec(text)
  if (m) {
    return explicitOffsetTimestamp(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, m[6] ? +m[6] : 0, fractionToMs(m[7] ?? ''), m[8]!)
  }
  // Year-first dates and datetimes, interpreted in the configured timezone.
  m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,9}))?)?$/.exec(text)
  if (m) {
    if (m[4] === undefined) return fixed(+m[1]!, +m[2]!, +m[3]!)
    return full(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, m[6] ? +m[6] : 0, m[7] ?? '')
  }
  // Compact date + separated time (e.g. 20261223 12:30:00).
  m = /^(\d{8})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text)
  if (m) {
    const parts = compactDateParts(m[1]!)
    if (parts === null) return null
    return full(parts.year, parts.month, parts.day, +m[2]!, +m[3]!, m[4] ? +m[4] : 0)
  }
  // Ambiguous day/month order without a leading year: only accept unambiguous values
  // (same numbers, or one component > 12); otherwise refuse to guess.
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text)
  if (m) {
    const first = +m[1]!
    const second = +m[2]!
    const year = +m[3]!
    const hour = m[4] === undefined ? 0 : +m[4]!
    const minute = m[5] === undefined ? 0 : +m[5]!
    const secondTime = m[6] === undefined ? 0 : +m[6]!
    let month: number
    let day: number
    if (first === second) {
      month = first
      day = second
    } else if (first > 12 && second <= 12) {
      day = first
      month = second
    } else if (second > 12 && first <= 12) {
      month = first
      day = second
    } else {
      return null
    }
    return full(year, month, day, hour, minute, secondTime)
  }
  return null
}

function scalarText(item: unknown): string {
  if (isPlainObject(item)) {
    for (const field of ['text', 'name', 'value', 'en_name']) {
      if (field in item && !isPlainObject(item[field]) && !Array.isArray(item[field])) return String(item[field])
    }
    return String(item)
  }
  if (Array.isArray(item)) return item.map((part) => scalarText(part)).join('')
  return String(item)
}

function convertText(v: unknown): string {
  if (Array.isArray(v)) {
    return v
      .map((item) => {
        if (isPlainObject(item) && 'text' in item) return item.text === null || item.text === undefined ? '' : String(item.text)
        return scalarText(item)
      })
      .join('')
  }
  if (isPlainObject(v) && 'text' in v) return v.text === null || v.text === undefined ? '' : String(v.text)
  return String(v)
}

function convertNumber(v: unknown): unknown {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number') return v
  const text = String(v).replace(/,/g, '').trim()
  if (text === '') return v
  const parsed = Number(text)
  if (!Number.isFinite(parsed)) return v
  return Number.isInteger(parsed) ? parsed : parsed
}

function convertSelect(v: unknown): string {
  return String(v)
}

function convertMultiSelect(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((item) => scalarText(item))
  if (isPlainObject(v)) return [scalarText(v)]
  return String(v)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
}

function convertCheckbox(v: unknown): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  if (typeof v === 'string') return ['true', '1', 'yes', 'y', '是'].includes(v.trim().toLowerCase())
  return Boolean(v)
}

function convertUser(v: unknown): Array<Record<string, unknown>> {
  if (isPlainObject(v) && 'id' in v) return [{ id: String(v.id) }]
  if (Array.isArray(v)) {
    return v.map((item) => (isPlainObject(item) && 'id' in item ? { id: String(item.id) } : { id: String(item) }))
  }
  if (typeof v === 'string' && v.includes(',')) {
    return v
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '')
      .map((id) => ({ id }))
  }
  return [{ id: String(v) }]
}

function convertPhone(v: unknown): string {
  return String(v)
}

function convertUrl(v: unknown): unknown {
  if (isPlainObject(v) && typeof v.link === 'string' && v.link !== '') {
    return { text: typeof v.text === 'string' && v.text !== '' ? v.text : v.link, link: v.link }
  }
  const s = String(v)
  return { text: s, link: s }
}

function attachmentToken(item: unknown): string {
  if (isPlainObject(item)) {
    if (typeof item.file_token === 'string' && item.file_token.trim() !== '') return item.file_token
    throw new Error(`附件值缺少 file_token: ${JSON.stringify(item)}`)
  }
  if (typeof item === 'string') {
    const token = item.trim()
    if (token !== '') return token
  }
  throw new Error(`附件值无效: ${JSON.stringify(item)}`)
}

function convertAttachment(v: unknown): Array<{ file_token: string }> {
  if (Array.isArray(v)) return v.map((item) => ({ file_token: attachmentToken(item) }))
  if (isPlainObject(v)) return [{ file_token: attachmentToken(v) }]
  return String(v)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => ({ file_token: attachmentToken(part) }))
}

const FIELD_TYPE_CONVERTERS: Record<number, (v: unknown) => unknown> = {
  1: convertText,
  2: convertNumber,
  3: convertSelect,
  4: convertMultiSelect,
  5: toTimestamp,
  7: convertCheckbox,
  11: convertUser,
  13: convertPhone,
  15: convertUrl,
  17: convertAttachment,
}

/** Convert raw rows in place into Feishu Bitable field-value shapes, matching the legacy write node. */
export function convertRows(rows: Array<Record<string, unknown>>, fieldsType: FieldTypeMap, timeZone: string = defaultTimeZone()): Array<Record<string, unknown>> {
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!
    for (const key of Object.keys(row)) {
      const fieldType = Object.prototype.hasOwnProperty.call(fieldsType, key) ? fieldsType[key] : undefined
      if (fieldType === undefined || READONLY_FIELD_TYPES.has(fieldType)) {
        delete row[key]
        continue
      }
      if (row[key] === null || row[key] === undefined) {
        delete row[key]
        continue
      }
      if (fieldType === 5) {
        const timestamp = toTimestamp(row[key], timeZone)
        if (timestamp === null) {
          let rawText = ''
          try {
            rawText = JSON.stringify(row[key])
          } catch {
            rawText = String(row[key])
          }
          throw new Error(`rows[${index}] 字段 "${key}" 的日期值无法解析: ${String(rawText).slice(0, 120)}（支持 YYYY-MM-DD、YYYYMMDD、YYYYMMDDHHmmss、带时区 ISO 8601 等）`)
        }
        row[key] = timestamp
        continue
      }
      const converter = FIELD_TYPE_CONVERTERS[fieldType]
      if (!converter) continue
      let next: unknown
      try {
        next = converter(row[key])
      } catch (error) {
        throw new Error(`rows[${index}] 字段 "${key}" 转换失败: ${errorMessage(error)}`)
      }
      if (next === null || next === undefined) delete row[key]
      else row[key] = next
    }
  }
  return rows
}

function richTextValue(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (Array.isArray(v)) return v.map((item) => richTextValue(item)).join('')
  if (isPlainObject(v)) {
    if ('text' in v) return richTextValue(v.text)
    if ('value' in v) return richTextValue(v.value)
    return scalarText(v)
  }
  return String(v)
}

function listValues(v: unknown, tokenKeys: string[]): string[] {
  const items = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : v === null || v === undefined ? [] : [v]
  const out: string[] = []
  for (const item of items) {
    if (isPlainObject(item)) {
      let picked: string | undefined
      for (const key of tokenKeys) {
        const candidate = item[key]
        if (candidate !== null && candidate !== undefined && !isPlainObject(candidate) && !Array.isArray(candidate)) {
          const text = String(candidate).trim()
          if (text !== '') {
            picked = text
            break
          }
        }
      }
      if (picked !== undefined) out.push(picked)
      else out.push(String(item).trim())
      continue
    }
    const text = String(item ?? '').trim()
    if (text !== '') out.push(text)
  }
  return out
}

function urlKeyValue(v: unknown): unknown {
  if (isPlainObject(v)) {
    for (const field of ['link', 'text', 'value']) {
      if (field in v && v[field] !== null && v[field] !== undefined) return urlKeyValue(v[field])
    }
    return v
  }
  return v
}

function userKeyIds(v: unknown): string[] {
  const items = Array.isArray(v) ? v : [v]
  const ids: string[] = []
  for (const item of items) {
    if (isPlainObject(item)) {
      if ('id' in item && item.id !== null && item.id !== undefined) ids.push(String(item.id))
      else if ('name' in item && item.name !== null && item.name !== undefined) ids.push(String(item.name))
      else ids.push(String(item))
    } else if (item !== null && item !== undefined) {
      ids.push(String(item))
    }
  }
  return ids.filter((id) => id !== '').sort()
}

/**
 * Normalize a field value to a comparable key, using the target field type when known.
 * Text keeps commas verbatim (rich read-back segments are concatenated), multi-select
 * and attachments become sorted token arrays, and people become sorted ids.
 */
export function normKeyValue(v: unknown, fieldType?: number): unknown {
  if (v === null || v === undefined) return null
  switch (fieldType) {
    case 1:
      return richTextValue(v)
    case 2: {
      if (typeof v === 'number') return v
      if (typeof v === 'boolean') return v ? 1 : 0
      const text = String(v).replace(/,/g, '').trim()
      if (text === '') return ''
      const num = Number(text)
      return Number.isFinite(num) ? num : v
    }
    case 3:
      return richTextValue(v).trim()
    case 4:
      return listValues(v, ['text', 'name', 'value', 'en_name']).sort()
    case 5: {
      if (typeof v === 'number') return v
      if (typeof v === 'string' && v.trim() !== '') {
        const num = Number(v.trim())
        if (Number.isFinite(num)) return num
      }
      return v
    }
    case 7: {
      if (typeof v === 'boolean') return v
      if (typeof v === 'number') return v !== 0
      if (typeof v === 'string') return ['true', '1', 'yes', 'y', '是'].includes(v.trim().toLowerCase())
      return Boolean(v)
    }
    case 11:
      return userKeyIds(v)
    case 13:
      return richTextValue(v)
    case 15:
      return urlKeyValue(v)
    case 17:
      return listValues(v, ['file_token', 'token', 'name']).sort()
    default:
      break
  }
  if (isPlainObject(v)) {
    for (const field of ['link', 'timestamp', 'text', 'id', 'name', 'value', 'file_token']) {
      if (field in v) return normKeyValue(v[field])
    }
    return v
  }
  if (Array.isArray(v)) {
    const items = v.map((item) => String(normKeyValue(item))).sort()
    return items.length === 1 ? items[0] : items
  }
  if (typeof v === 'number' && Number.isInteger(v)) return v
  return v
}

function fieldTypeFor(fieldsType: FieldTypeMap | undefined, key: string): number | undefined {
  if (fieldsType === undefined) return undefined
  return Object.prototype.hasOwnProperty.call(fieldsType, key) ? fieldsType[key] : undefined
}

/** Compute the canonical lookup key for `update_keys`; any null key means the row never matches/deletes. */
export function buildKey(fields: Record<string, unknown>, updateKeys: string[], fieldsType?: FieldTypeMap): string | null {
  const values: unknown[] = []
  for (const key of updateKeys) {
    const value = Object.prototype.hasOwnProperty.call(fields, key) ? fields[key] : undefined
    if (value === null || value === undefined) return null
    values.push(normKeyValue(value, fieldTypeFor(fieldsType, key)))
  }
  return JSON.stringify(values)
}

/** Incremental mode: return existing record ids whose update keys occur in the new data. */
export function computeRecordsToDelete(
  records: BitableRecord[],
  rows: Array<Record<string, unknown>>,
  updateKeys: string[],
  fieldsType?: FieldTypeMap,
): string[] {
  const existing = new Map<string, Set<string>>()
  for (const record of records) {
    const key = buildKey(record.fields ?? {}, updateKeys, fieldsType)
    if (key === null) continue
    const set = existing.get(key) ?? new Set<string>()
    set.add(record.record_id)
    existing.set(key, set)
  }
  const toDelete: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const key = buildKey(row, updateKeys, fieldsType)
    if (key === null) continue
    for (const recordId of existing.get(key) ?? []) {
      if (!seen.has(recordId)) {
        seen.add(recordId)
        toDelete.push(recordId)
      }
    }
  }
  return toDelete
}

/** Reject update_keys that cannot be written/compared, before any delete/create happens. */
export function validateUpdateKeys(updateKeys: string[], fieldsType: FieldTypeMap): void {
  const missing = updateKeys.filter((key) => !Object.prototype.hasOwnProperty.call(fieldsType, key))
  if (missing.length > 0) throw new Error(`update_keys 中的字段在目标表中不存在，已拒绝写入: ${missing.join(', ')}`)
  const readonly = updateKeys.filter((key) => READONLY_FIELD_TYPES.has(fieldsType[key]!))
  if (readonly.length > 0) throw new Error(`update_keys 中的字段是只读/不可写字段，不能作为增量键，已拒绝写入: ${readonly.join(', ')}`)
  const unsupported = updateKeys.filter((key) => {
    const type = fieldsType[key]!
    return type !== 5 && FIELD_TYPE_CONVERTERS[type] === undefined
  })
  if (unsupported.length > 0) {
    throw new Error(`update_keys 中的字段类型不支持作为增量键，已拒绝写入: ${unsupported.map((key) => `${key}(type=${fieldsType[key]})`).join(', ')}`)
  }
}

function assertUpdateKeyValues(rows: Array<Record<string, unknown>>, updateKeys: string[]): void {
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!
    for (const key of updateKeys) {
      const value = Object.prototype.hasOwnProperty.call(row, key) ? row[key] : undefined
      const empty =
        value === null ||
        value === undefined ||
        (typeof value === 'string' && value.trim() === '') ||
        (Array.isArray(value) && value.length === 0)
      if (empty) {
        throw new Error(`incremental 模式 rows[${index}] 的更新键 "${key}" 缺失或转换后为空，已拒绝写入（避免旧记录无法命中而重复写入）`)
      }
    }
  }
}

function assertFullModeNotEmpty(mode: 'full' | 'incremental', length: number, config: BitableWriteConfig): void {
  if (mode === 'full' && length === 0 && config.allow_empty !== true && config.expect_rows !== 0) {
    throw new Error('full 模式 rows 为空会清空整张数据表，已拒绝写入；如确认清空请显式设置 allow_empty=true 或 expect_rows=0')
  }
}

function rowsFromConfig(raw: unknown): Array<Record<string, unknown>> {
  let value = raw
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') throw new Error('feishu.bitable_write 的 rows 不能为空；请用 ${节点key.data.rows} 引用上游结果集')
    try {
      value = JSON.parse(text)
    } catch {
      throw new Error('feishu.bitable_write 的 rows 需要是对象数组：请用 ${节点key.data.rows} 引用上游结果集（或传入合法 JSON 数组）')
    }
  }
  if (!Array.isArray(value)) {
    throw new Error('feishu.bitable_write 的 rows 必须是对象数组，例如 ${query.data.rows}')
  }
  return value.map((item, index) => {
    if (!isPlainObject(item)) throw new Error(`feishu.bitable_write 的 rows[${index}] 不是对象`)
    return { ...item }
  })
}

export function checkRowCount(length: number, config: Pick<BitableWriteConfig, 'expect_rows' | 'min_rows' | 'max_rows'>): void {
  if (config.expect_rows !== undefined && length !== config.expect_rows) {
    throw new Error(`行数断言失败：期望恰好 ${config.expect_rows} 行，实际 ${length} 行（拒绝写入多维表格）`)
  }
  if (config.min_rows !== undefined && length < config.min_rows) {
    throw new Error(`行数断言失败：至少需要 ${config.min_rows} 行，实际 ${length} 行（拒绝写入多维表格）`)
  }
  if (config.max_rows !== undefined && length > config.max_rows) {
    throw new Error(`行数断言失败：最多允许 ${config.max_rows} 行，实际 ${length} 行（拒绝写入多维表格）`)
  }
}

function splitByChunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size))
  return chunks
}

interface SortKey {
  missing: boolean
  kind: 0 | 1
  num: number
  text: string
}

function sortRows(rows: Array<Record<string, unknown>>, sortField: string, reverse: boolean): void {
  if (!sortField) return
  const keyOf = (row: Record<string, unknown>): SortKey => {
    const value = Object.prototype.hasOwnProperty.call(row, sortField) ? row[sortField] : undefined
    if (value === null || value === undefined) return { missing: true, kind: 1, num: 0, text: '' }
    const text = String(value).trim()
    if (text === '') return { missing: true, kind: 1, num: 0, text: '' }
    const num = Number(text.replace(/,/g, ''))
    if (Number.isFinite(num)) return { missing: false, kind: 0, num, text }
    return { missing: false, kind: 1, num: 0, text }
  }
  rows.sort((a, b) => {
    const ka = keyOf(a)
    const kb = keyOf(b)
    // Missing/empty values always sort last, including in descending order.
    if (ka.missing || kb.missing) {
      if (ka.missing && kb.missing) return 0
      return ka.missing ? 1 : -1
    }
    let order = 0
    if (ka.kind !== kb.kind) order = ka.kind - kb.kind
    else if (ka.kind === 0) order = ka.num - kb.num
    else order = ka.text < kb.text ? -1 : ka.text > kb.text ? 1 : 0
    return reverse ? -order : order
  })
}

async function listFields(appToken: string, tableId: string, signal: AbortSignal): Promise<FieldTypeMap> {
  const fields: FieldTypeMap = Object.create(null) as FieldTypeMap
  const seenTokens = new Set<string>()
  let pageToken: string | undefined
  for (;;) {
    const query: Record<string, string | number> = { page_size: 100 }
    if (pageToken !== undefined && pageToken !== '') query.page_token = pageToken
    const response = await feishuRequest<{ data?: { items?: unknown; has_more?: unknown; page_token?: unknown } }>({
      apiName: '读取多维表格字段',
      method: 'GET',
      path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields`,
      query,
      signal,
    })
    const data = isPlainObject(response.data) ? response.data : {}
    const items = Array.isArray(data.items) ? data.items : []
    for (const item of items) {
      if (!isPlainObject(item)) continue
      if (typeof item.field_name === 'string' && typeof item.type === 'number') fields[item.field_name] = item.type
    }
    const nextToken = typeof data.page_token === 'string' ? data.page_token : ''
    if (data.has_more !== true || nextToken === '' || nextToken === pageToken || seenTokens.has(nextToken)) break
    seenTokens.add(nextToken)
    pageToken = nextToken
  }
  return fields
}

async function searchRecords(appToken: string, tableId: string, signal: AbortSignal, logger: { info(message: string): void }): Promise<BitableRecord[]> {
  const records: BitableRecord[] = []
  const seenTokens = new Set<string>()
  let pageToken: string | undefined
  for (;;) {
    const query: Record<string, string | number> = { page_size: 500 }
    if (pageToken !== undefined && pageToken !== '') query.page_token = pageToken
    const response = await feishuRequest<{ data?: { items?: unknown; has_more?: unknown; page_token?: unknown } }>({
      apiName: '读取现有记录',
      method: 'POST',
      path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/search`,
      query,
      body: {},
      signal,
      idempotent: true,
    })
    const data = isPlainObject(response.data) ? response.data : {}
    const items = Array.isArray(data.items) ? data.items : []
    for (const item of items) {
      if (!isPlainObject(item)) continue
      records.push({
        record_id: validateRecordId(item.record_id, '读取现有记录'),
        fields: isPlainObject(item.fields) ? item.fields : {},
      })
    }
    if (items.length === 0) break
    const nextToken = typeof data.page_token === 'string' ? data.page_token : ''
    if (data.has_more !== true || nextToken === '' || nextToken === pageToken || seenTokens.has(nextToken)) break
    seenTokens.add(nextToken)
    pageToken = nextToken
  }
  logger.info(`多维表格 ${appToken}/${tableId} 现有 ${records.length} 条记录`)
  return records
}

function validateRecordId(value: unknown, context: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`飞书 API ${context} 响应缺少合法的 record_id`)
  }
  return value
}

async function batchDelete(appToken: string, tableId: string, recordIds: string[], signal?: AbortSignal): Promise<number> {
  let confirmedTotal = 0
  for (const chunk of splitByChunk(recordIds, DELETE_CHUNK_SIZE)) {
    let response: { data?: { records?: unknown } }
    try {
      response = await feishuRequest<{ data?: { records?: unknown } }>({
        apiName: '批量删除多维表格记录',
        method: 'POST',
        path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/batch_delete`,
        body: { records: chunk },
        signal,
      })
    } catch (error) {
      throw new Error(
        `批量删除多维表格记录失败：本批请求 ${chunk.length} 条，累计已确认删除 ${confirmedTotal} 条，共待删 ${recordIds.length} 条（未确认 ${recordIds.length - confirmedTotal} 条）：${errorMessage(error)}`,
        { cause: error },
      )
    }
    const records = isPlainObject(response.data) && Array.isArray(response.data.records) ? response.data.records : null
    if (records === null) {
      throw new Error(
        `批量删除多维表格记录响应缺少 records：本批请求 ${chunk.length} 条，累计已确认删除 ${confirmedTotal} 条，共待删 ${recordIds.length} 条（未确认 ${recordIds.length - confirmedTotal} 条）`,
      )
    }
    const deletedIds = new Set<string>()
    for (const item of records) {
      if (isPlainObject(item) && item.deleted === true && typeof item.record_id === 'string' && item.record_id !== '') {
        deletedIds.add(item.record_id)
      }
    }
    const confirmedChunk = chunk.filter((id) => deletedIds.has(id)).length
    if (records.length !== chunk.length || confirmedChunk !== chunk.length) {
      throw new Error(
        `批量删除多维表格记录响应异常：本批请求 ${chunk.length} 条，响应 ${records.length} 条，确认删除 ${confirmedChunk} 条；累计已确认删除 ${confirmedTotal + confirmedChunk} 条，共待删 ${recordIds.length} 条（未确认 ${recordIds.length - confirmedTotal - confirmedChunk} 条）`,
      )
    }
    confirmedTotal += chunk.length
  }
  return confirmedTotal
}

interface WriteLogger {
  info(message: string): void
}

async function batchCreate(
  appToken: string,
  tableId: string,
  rows: Array<Record<string, unknown>>,
  signal: AbortSignal,
  logger: WriteLogger,
): Promise<string[]> {
  const createdIds: string[] = []
  try {
    for (const chunk of splitByChunk(rows, CREATE_CHUNK_SIZE)) {
      const response = await feishuRequest<{ data?: { records?: unknown } }>({
        apiName: '批量写入多维表格记录',
        method: 'POST',
        path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/batch_create`,
        body: { records: chunk.map((fields) => ({ fields })) },
        signal,
      })
      const records = isPlainObject(response.data) && Array.isArray(response.data.records) ? response.data.records : null
      if (records === null) {
        throw new Error(`批量写入多维表格记录响应缺少 records（本批请求 ${chunk.length} 条），已中止后续写入`)
      }
      // Collect every usable record_id first so a short/malformed response can still
      // roll back the records the server reported creating.
      for (const record of records) {
        if (isPlainObject(record) && typeof record.record_id === 'string' && record.record_id.trim() !== '') {
          createdIds.push(record.record_id)
        }
      }
      if (records.length !== chunk.length) {
        throw new Error(`批量写入多维表格记录响应记录数不符：本批请求 ${chunk.length} 条，返回 ${records.length} 条，已中止后续写入`)
      }
      if (!records.every((record) => isPlainObject(record) && typeof record.record_id === 'string' && record.record_id.trim() !== '')) {
        throw new Error('批量写入多维表格记录响应缺少合法的 record_id，已中止后续写入')
      }
    }
    return createdIds
  } catch (error) {
    if (createdIds.length > 0) {
      try {
        // Compensation must not inherit an aborted/timed-out caller signal.
        const rolledBack = await batchDelete(appToken, tableId, createdIds)
        logger.info(`创建失败，已回滚删除本次创建的 ${rolledBack} 条新记录`)
      } catch (rollbackError) {
        logger.info(`回滚删除失败，残留 ${createdIds.length} 条新记录（record_id: ${createdIds.join(',')}）：${errorMessage(rollbackError)}`)
      }
    }
    throw error
  }
}

const CONFIG_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  title: '写入飞书多维表格配置',
  required: ['rows', 'app_token', 'table_id'],
  properties: {
    rows: {
      type: ['string', 'array'],
      format: 'textarea',
      items: { type: 'object' },
      title: '待写入数据（行数组）',
      description: '上游结果集，解析后必须是 list[dict]；在字段中填写模板，例如 ${query.data.rows}',
      'x-help': '填上游结果集模板，如 ${query.data.rows}；解析后须为对象数组。',
      placeholder: '${query.data.rows}',
    },
    app_token: {
      type: 'string',
      minLength: 1,
      title: '多维表格 app_token',
      description: '飞书多维表格的 app_token（bascn 开头）',
      'x-help': '多维表格链接中 bascn 开头的段（/base/ 后）。',
      placeholder: 'bascnxxxxxxxx',
    },
    table_id: {
      type: 'string',
      minLength: 1,
      title: '数据表 table_id',
      description: '多维表格内数据表的 table_id（tbl 开头）',
      'x-help': '数据表链接中 tbl 开头的段（table= 后）。',
      placeholder: 'tblxxxxxxxx',
    },
    write_mode: {
      type: 'string',
      enum: ['full', 'incremental'],
      default: 'full',
      title: '写入模式',
      description: 'full = 清空后写入全部；incremental = 只删除 update_keys 命中的旧记录后写入',
      'x-help': 'full 清空后写入；incremental 只替换 update_keys 命中的旧记录。',
    },
    update_keys: {
      type: 'array',
      items: { type: 'string' },
      default: [],
      title: '增量更新键',
      description: '写入模式为 incremental 时必填；按这些列匹配要替换的旧记录',
      'x-help': 'incremental 必填；按这些列的值匹配旧记录，如 ["日期","门店"]。',
    },
    sort_field: {
      type: 'string',
      default: '',
      title: '写入前排序字段',
      description: '留空不排序；需要保持输出顺序时指定一个数值字段名',
      'x-help': '写入前按该字段排序，留空不排序。',
    },
    sort_desc: {
      type: 'boolean',
      default: false,
      title: '排序降序',
      description: 'sort_field 非空时生效：按降序排列',
      'x-help': '开=降序，关=升序。',
    },
    expect_rows: {
      type: 'integer',
      minimum: 0,
      title: '期望行数（精确）',
      description: '与实际行数不符时拒绝写入多维表格',
      'x-help': '实际行数必须恰好等于此值，否则拒绝写入。',
    },
    min_rows: {
      type: 'integer',
      minimum: 0,
      title: '最小行数',
      description: '实际行数少于此值时拒绝写入多维表格',
      'x-help': '实际行数少于该值时拒绝写入。',
    },
    max_rows: {
      type: 'integer',
      minimum: 0,
      title: '最大行数',
      description: '实际行数多于此值时拒绝写入多维表格',
      'x-help': '实际行数多于该值时拒绝写入。',
    },
    allow_empty: {
      type: 'boolean',
      default: false,
      title: '允许空数据清空',
      description: 'full 模式 rows 为空时默认拒绝写入；只有显式设为 true 或 expect_rows=0 时才允许清空目标表',
      'x-help': 'full 且 rows 为空时默认拒绝；确认清空才开。',
    },
    preview_limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      default: 20,
      title: '测试通道预览行数',
      description: '测试通道只返回前 N 行预览，不写入多维表格（1–200，默认 20）',
      'x-help': '测试通道最多预览多少行，默认 20；不写入。',
    },
    timezone: {
      type: 'string',
      default: 'Asia/Shanghai',
      title: '日期转换时区',
      description: '把日期字符串转换为毫秒时间戳时使用的 IANA 时区；默认 Asia/Shanghai',
      'x-help': '日期转换时区（IANA），如 Asia/Shanghai；默认 Asia/Shanghai。',
    },
  },
} as const

function validateConfig(config: BitableWriteConfig): Issue[] {
  const issues: Issue[] = []
  const push = (message: string, field?: string, level: 'error' | 'warning' = 'error', code = 'invalid-bitable-write-config'): void => {
    issues.push({ level, code, message, ...(field ? { field } : {}) } as Issue)
  }
  if (typeof config.app_token !== 'string' || config.app_token.trim() === '') push('app_token 必须是非空字符串', 'app_token')
  if (typeof config.table_id !== 'string' || config.table_id.trim() === '') push('table_id 必须是非空字符串', 'table_id')
  const rows = config.rows
  let emptyRows: boolean | null = null
  if (rows === undefined || rows === null || (typeof rows === 'string' && rows.trim() === '')) {
    push('rows 必须填写上游结果集模板（如 ${query.data.rows}）', 'rows')
  } else if (Array.isArray(rows)) {
    emptyRows = rows.length === 0
    if (rows.some((item) => !isPlainObject(item))) push('rows 的每一项都必须是对象（列名 -> 值）', 'rows')
  } else if (typeof rows === 'string') {
    if (!rows.includes('${')) {
      try {
        const parsed = JSON.parse(rows) as unknown
        if (!Array.isArray(parsed)) push('rows 必须是对象数组', 'rows')
        else {
          emptyRows = parsed.length === 0
          if (parsed.some((item) => !isPlainObject(item))) push('rows 必须是对象数组', 'rows')
        }
      } catch {
        push('rows 需要是对象数组，或引用上游结果集的模板（如 ${query.data.rows}）', 'rows')
      }
    }
  } else {
    push('rows 必须是对象数组或上游结果集模板字符串', 'rows')
  }
  const mode = config.write_mode ?? 'full'
  if (mode !== 'full' && mode !== 'incremental') push('write_mode 只支持 full 或 incremental', 'write_mode')
  const updateKeys = config.update_keys ?? []
  if (!Array.isArray(updateKeys) || updateKeys.some((key) => typeof key !== 'string' || key.trim() === '')) {
    push('update_keys 必须是非空字符串数组', 'update_keys')
  } else if (mode === 'incremental' && updateKeys.length === 0) {
    push('写入模式为 incremental 时必须提供 update_keys', 'update_keys', 'error', 'incremental_without_keys')
  }
  if (config.sort_field !== undefined && typeof config.sort_field !== 'string') push('sort_field 必须是字符串', 'sort_field')
  if (config.sort_desc !== undefined && typeof config.sort_desc !== 'boolean') push('sort_desc 必须是布尔值', 'sort_desc')
  if (config.allow_empty !== undefined && typeof config.allow_empty !== 'boolean') push('allow_empty 必须是布尔值', 'allow_empty')
  if (mode === 'full' && emptyRows === true && config.allow_empty !== true && config.expect_rows !== 0) {
    push('full 模式 rows 为空会清空整张数据表；如确认清空请显式设置 allow_empty=true 或 expect_rows=0', 'rows', 'error', 'empty_full_rows')
  }
  for (const key of ['expect_rows', 'min_rows', 'max_rows'] as const) {
    const value = config[key]
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 0)) {
      push(`${key} 必须是非负整数`, key)
    }
  }
  if (config.preview_limit !== undefined && (typeof config.preview_limit !== 'number' || !Number.isInteger(config.preview_limit) || config.preview_limit < 1 || config.preview_limit > 200)) {
    push('preview_limit 必须是 1–200 的整数', 'preview_limit')
  }
  if (config.timezone !== undefined && typeof config.timezone !== 'string') {
    push('timezone 必须是合法的 IANA 时区名（如 Asia/Shanghai）', 'timezone')
  } else if (!isValidTimeZone(resolveTimeZone(config.timezone))) {
    push('timezone 必须是合法的 IANA 时区名（如 Asia/Shanghai）', 'timezone')
  }
  const hasExpect = config.expect_rows !== undefined
  const hasRange = config.min_rows !== undefined || config.max_rows !== undefined
  if (hasExpect && hasRange) {
    push('expect_rows 与 min_rows/max_rows 同时填了；精确断言已含范围语义，建议只留一个', 'expect_rows', 'warning', 'redundant_row_assert')
  }
  if (config.min_rows !== undefined && config.max_rows !== undefined && config.min_rows > config.max_rows) {
    push('min_rows 大于 max_rows，永远无法通过断言', 'min_rows', 'error', 'bad_range')
  }
  if (!hasExpect && !hasRange) {
    push('建议填写 expect_rows 或 min_rows：行数异常时能拦住脏数据写进线上表', 'expect_rows', 'warning', 'no_row_assert')
  }
  return issues
}

export const bitableWriteNode: NodeDefinition<BitableWriteConfig, BitableWriteOutput> = {
  code: 'feishu.bitable_write',
  category: CATEGORY,
  displayName: '写入飞书多维表格',
  description: '把上游结果集（对象数组）按字段类型转换后写入飞书多维表格，支持全量刷新、增量替换与行数断言；测试通道只预览不写入',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputs: ['written_count', 'deleted_count', 'rows_affected', 'table_id', 'app_token', 'write_mode'],
  sideEffects: true,
  configSchema: CONFIG_SCHEMA as unknown as Record<string, unknown>,
  docs: [
    '## 写入飞书多维表格（feishu.bitable_write）',
    '',
    '接收上游节点输出的**对象数组**（如 `${query.data.rows}`），把每行写入飞书多维表格。写入与查询解耦：上游可以是 OLAP 查询、代码节点、HTTP 请求等任意数据源。',
    '',
    '### 凭据（环境变量）',
    '- `EPS_FEISHU_APP_ID`、`EPS_FEISHU_APP_SECRET`：飞书自建应用凭据，缺任一时调用报清晰错误。',
    '- `EPS_FEISHU_BASE_URL`：可选，默认 `https://open.feishu.cn`。',
    '- `tenant_access_token` 在进程内按应用缓存（有效期提前 60 秒刷新）。',
    '',
    '### 配置',
    '- `rows`（必填）：上游结果集模板，例如 `${query.data.rows}`。运行时解析后必须是对象数组（每行 key 为多维表格字段名）；也接受合法 JSON 数组字符串。',
    '- `app_token`、`table_id`（必填）：多维表格 app_token 与数据表 table_id。',
    '- `write_mode`：`full`（默认，全量替换旧记录）或 `incremental`（只替换 update_keys 命中的旧记录）。',
    '- `update_keys`：incremental 必填，字符串数组；文本字段作键时 SQL 侧请 cast 为字符串。',
    '- `sort_field` / `sort_desc`：写入前按字段排序（可选）。',
    '- `expect_rows` / `min_rows` / `max_rows`：行数断言，不符时抛错拒绝写入。',
    '- `allow_empty`：full 模式 rows 为空时默认拒绝；仅显式 `true` 或 `expect_rows=0` 允许清空目标表。',
    '- `preview_limit`：测试通道预览行数（默认 20，1–200）。',
    '- `timezone`：日期字符串转毫秒时间戳使用的 IANA 时区（默认 `Asia/Shanghai`，也读取 `EPS_TIMEZONE`）；明确的 ISO 8601 时区（Z/±HH:MM）按绝对时间解析。',
    '',
    '### 字段类型转换',
    '- 先读取目标表字段类型，再把每行按字段类型转换；表中不存在的字段、只读字段（公式/查找/关联等）与 null 值自动剔除。',
    '- 正式写入前预检：incremental 的 update_keys 必须在目标表中存在且可写（只读/不支持类型直接报错）；转换后任一行为空或 update_keys 值缺失/为空时拒绝写入（均发生在任何删除/写入之前）。',
    '- 文本/单选/电话→字符串（兼容多维表格读回的富文本段数组）；数字→数值；多选→字符串数组；日期→毫秒时间戳（支持 YYYY-MM-DD、YYYYMMDD、YYYYMMDDHHmmss、带 Z/偏移的 ISO 8601；无法解析或歧义日期直接报错，不静默删列）；复选框→布尔；人员→`[{id}]`；超链接→`{text,link}`；附件→`[{file_token}]`（兼容读回的附件对象）。',
    '',
    '### 写入与输出',
    '- 读取现有记录；full 删除全部旧记录，incremental 仅删除新数据 update_keys 命中的旧记录（增量键按字段类型归一化：文本保留逗号并拼接富文本段、多选/附件排序、人员按 id）；按 500 条分批删除与创建；先写入新记录，成功后再删除旧记录。',
    '- 创建响应缺少 records/record_id 或数量不符时报错并停止删旧；创建失败时用独立于取消信号的请求回滚本次已创建记录，回滚结果记录到日志；删除响应逐条确认 `deleted=true` 并按确认数计数，删除失败错误中报告已写入/已确认删除/未确认数量。',
    '- 输出 `{ written_count, deleted_count, rows_affected, table_id, app_token, write_mode }`：written_count=已创建数，deleted_count=已确认删除数，rows_affected=已创建数；`rows` 不再作为输出键。',
    '',
    '### 测试通道',
    '- `sideEffects=true`：测试通道执行与真实通道一致的本地校验（含 full 空数据拒绝、排序），并返回按 sort_field 排序后的前 preview_limit 行预览，不读取/写入多维表格，也不发网络请求。',
    '',
    '### 错误与限制',
    '- 凭据缺失、网络错误、超时、取消、非 2xx 响应或响应 code != 0 都会使节点失败；错误信息包含 API 名、code、msg、log_id，不包含 app secret 或 access token。',
  ].join('\n'),
  validate(config) {
    return validateConfig(config)
  },
  async dryRun(config, ctx): Promise<DryRunResult> {
    let rows: Array<Record<string, unknown>>
    try {
      if (typeof config.app_token !== 'string' || config.app_token.trim() === '') throw new Error('feishu.bitable_write 需要非空的 app_token')
      if (typeof config.table_id !== 'string' || config.table_id.trim() === '') throw new Error('feishu.bitable_write 需要非空的 table_id')
      const mode: 'full' | 'incremental' = config.write_mode ?? 'full'
      if (mode !== 'full' && mode !== 'incremental') throw new Error('feishu.bitable_write 的 write_mode 只支持 full 或 incremental')
      const updateKeys = Array.isArray(config.update_keys) ? config.update_keys.filter((key): key is string => typeof key === 'string' && key.trim() !== '') : []
      if (mode === 'incremental' && updateKeys.length === 0) throw new Error('feishu.bitable_write 写入模式为 incremental 时必须提供 update_keys')
      if (config.timezone !== undefined && typeof config.timezone !== 'string') throw new Error(`timezone 不是合法时区: ${String(config.timezone)}`)
      const timeZone = resolveTimeZone(config.timezone)
      if (!isValidTimeZone(timeZone)) throw new Error(`timezone 不是合法时区: ${timeZone}`)
      const limit = config.preview_limit ?? 20
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('preview_limit 必须是 1–200 的整数')
      rows = rowsFromConfig(config.rows)
      checkRowCount(rows.length, config)
      assertFullModeNotEmpty(mode, rows.length, config)
      sortRows(rows, typeof config.sort_field === 'string' ? config.sort_field : '', config.sort_desc === true)
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
    const limit = config.preview_limit ?? 20
    const mode = config.write_mode ?? 'full'
    const preview = {
      skipped: true,
      rows: rows.length,
      sample: rows.slice(0, limit),
      write_mode: mode,
      app_token: config.app_token,
      table_id: config.table_id,
    }
    ctx.logger.info(`[dryRun] 测试通道只预览，不写入多维表格（${rows.length} 行，write_mode=${mode}）`)
    return {
      ok: true,
      preview,
      output: preview,
      message: `测试通道预览成功：${rows.length} 行（未写入多维表格）`,
      logs: [`[dryRun] 测试通道只预览，不写入多维表格（${rows.length} 行，write_mode=${mode}）`],
    }
  },
  async execute(input, ctx): Promise<BitableWriteOutput> {
    const config = input.config ?? ({} as BitableWriteConfig)
    const appToken = typeof config.app_token === 'string' ? config.app_token.trim() : ''
    const tableId = typeof config.table_id === 'string' ? config.table_id.trim() : ''
    if (appToken === '') throw new Error('feishu.bitable_write 需要非空的 app_token')
    if (tableId === '') throw new Error('feishu.bitable_write 需要非空的 table_id')
    const mode = config.write_mode ?? 'full'
    if (mode !== 'full' && mode !== 'incremental') throw new Error('feishu.bitable_write 的 write_mode 只支持 full 或 incremental')
    const updateKeys = Array.isArray(config.update_keys) ? config.update_keys.filter((key): key is string => typeof key === 'string' && key.trim() !== '').map((key) => key.trim()) : []
    if (mode === 'incremental' && updateKeys.length === 0) throw new Error('feishu.bitable_write 写入模式为 incremental 时必须提供 update_keys')
    const timeZone = config.timezone?.trim() || defaultTimeZone()
    if (!isValidTimeZone(timeZone)) throw new Error(`feishu.bitable_write 的 timezone 不是合法时区: ${timeZone}`)
    const rows = rowsFromConfig(config.rows)
    checkRowCount(rows.length, config)
    assertFullModeNotEmpty(mode, rows.length, config)
    if (config.expect_rows !== undefined || config.min_rows !== undefined || config.max_rows !== undefined) {
      ctx.logger.info(`行数断言通过：${rows.length} 行`)
    }
    sortRows(rows, typeof config.sort_field === 'string' ? config.sort_field : '', config.sort_desc === true)
    const fieldsType = await listFields(appToken, tableId, ctx.signal)
    if (updateKeys.length > 0) validateUpdateKeys(updateKeys, fieldsType)
    const converted = convertRows(rows.map((row) => ({ ...row })), fieldsType, timeZone)
    if (converted.length > 0) {
      const emptyIndex = converted.findIndex((row) => Object.keys(row).length === 0)
      if (emptyIndex !== -1) {
        throw new Error(`rows[${emptyIndex}] 转换后没有任何可写入字段（请检查该行的列名与目标表字段名/字段类型），已拒绝写入`)
      }
    }
    if (mode === 'incremental') assertUpdateKeyValues(converted, updateKeys)
    const existing = await searchRecords(appToken, tableId, ctx.signal, ctx.logger)
    let toDelete: string[]
    if (mode === 'incremental') {
      toDelete = computeRecordsToDelete(existing, converted, updateKeys, fieldsType)
      ctx.logger.info(`增量模式（键 ${updateKeys.join('、')}）：表内 ${existing.length} 条，命中待删 ${toDelete.length} 条，写入 ${converted.length} 条`)
    } else {
      toDelete = existing.map((record) => record.record_id)
      ctx.logger.info(`全量模式：删除 ${toDelete.length} 条，写入 ${converted.length} 条`)
    }
    // 先写入新记录（失败时删除本次已写入的新记录），成功后再删除旧记录，避免全量模式下中途失败把表清空。
    const createdIds = await batchCreate(appToken, tableId, converted, ctx.signal, ctx.logger)
    if (createdIds.length !== converted.length) {
      throw new Error(`批量写入多维表格记录返回的 record_id 数（${createdIds.length}）与待写入行数（${converted.length}）不一致，已停止删除旧记录`)
    }
    let deletedCount = 0
    try {
      deletedCount = await batchDelete(appToken, tableId, toDelete, ctx.signal)
    } catch (error) {
      throw new Error(
        `新记录已写入 ${createdIds.length} 条，但删除旧记录失败：${errorMessage(error)}。请检查表格并按需重试`,
        { cause: error },
      )
    }
    ctx.logger.info(`写入完成：写入 ${createdIds.length} 条，删除旧记录 ${deletedCount} 条`)
    return {
      written_count: createdIds.length,
      deleted_count: deletedCount,
      rows_affected: createdIds.length,
      table_id: tableId,
      app_token: appToken,
      write_mode: mode,
    }
  },
}
