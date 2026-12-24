import type { Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { feishuRequest } from './client.js'
import { errorMessage, isPlainObject } from './util.js'

export interface BitableReadConfig {
  app_token: string
  table_id: string
  field_names?: string[]
  filter_formula?: string
  filter_conditions?: unknown[]
  filter_conjunction?: 'and' | 'or'
  max_records?: number
  output_key?: string
  output_format?: 'records' | 'table'
}

export interface BitableRecord {
  record_id: string
  fields: Record<string, unknown>
}

export type BitableReadOutput = Record<string, unknown>

const PAGE_SIZE_LIMIT = 500
const RESERVED_OUTPUT_KEYS_RECORDS = ['record_count', 'rows_affected']
const RESERVED_OUTPUT_KEYS_TABLE = ['columns', 'rowcount', ...RESERVED_OUTPUT_KEYS_RECORDS]
const FILTER_OPERATORS = new Set([
  'is',
  'isNot',
  'contains',
  'doesNotContain',
  'isEmpty',
  'isNotEmpty',
  'isGreater',
  'isGreaterEqual',
  'isLess',
  'isLessEqual',
])
const FORMULA_OPERATORS: Record<string, string> = {
  '=': 'is',
  '==': 'is',
  '!=': 'isNot',
  '<>': 'isNot',
  '>': 'isGreater',
  '>=': 'isGreaterEqual',
  '<': 'isLess',
  '<=': 'isLessEqual',
}

export interface BitableFilterCondition {
  field_name: string
  operator: string
  value: string[]
}

export interface BitableFilter {
  conjunction: 'and' | 'or'
  conditions: BitableFilterCondition[]
}

function normalizeStructuredFilter(conditions: unknown[], conjunction: unknown, allowTemplateOperator = false): BitableFilter {
  if (conjunction !== 'and' && conjunction !== 'or') {
    throw new Error('filter_conjunction 只支持 and 或 or')
  }
  const normalized: BitableFilterCondition[] = []
  for (let index = 0; index < conditions.length; index += 1) {
    const item = conditions[index]
    if (!isPlainObject(item)) {
      throw new Error(`filter_conditions[${index}] 必须是对象 { field_name, operator, value }`)
    }
    const fieldName = typeof item.field_name === 'string' ? item.field_name.trim() : ''
    if (fieldName === '') throw new Error(`filter_conditions[${index}].field_name 必须是非空字符串`)
    const operator = typeof item.operator === 'string' ? item.operator.trim() : ''
    if (operator === '') throw new Error(`filter_conditions[${index}].operator 必须是非空字符串`)
    if (!(allowTemplateOperator && operator.includes('${')) && !FILTER_OPERATORS.has(operator)) {
      throw new Error(`filter_conditions[${index}].operator 不支持: ${operator}（官方支持 ${[...FILTER_OPERATORS].join('/')}）`)
    }
    let value: string[]
    if (operator === 'isEmpty' || operator === 'isNotEmpty') {
      if (item.value !== undefined && item.value !== null && !(Array.isArray(item.value) && item.value.length === 0)) {
        throw new Error(`filter_conditions[${index}] 的 operator=${operator} 时 value 必须为空数组 []（或不填）`)
      }
      value = []
    } else {
      if (item.value === undefined || item.value === null) {
        throw new Error(`filter_conditions[${index}]（${fieldName}）缺少 value`)
      }
      const rawValue = Array.isArray(item.value) ? item.value : [item.value]
      value = rawValue.map((entry, valueIndex) => {
        if (entry === null || entry === undefined || typeof entry === 'object') {
          throw new Error(`filter_conditions[${index}].value[${valueIndex}] 必须是字符串、数字或布尔值`)
        }
        if (typeof entry === 'boolean') return entry ? 'true' : 'false'
        return String(entry)
      })
    }
    normalized.push({ field_name: fieldName, operator, value })
  }
  return { conjunction, conditions: normalized }
}

function stripOuterParens(text: string): string {
  let expr = text.trim()
  for (;;) {
    if (!(expr.startsWith('(') && expr.endsWith(')'))) return expr
    let depth = 0
    let quote: string | null = null
    let closesAt = -1
    for (let i = 0; i < expr.length; i += 1) {
      const ch = expr[i]!
      if (quote) {
        if (ch === '\\') i += 1
        else if (ch === quote) quote = null
        continue
      }
      if (ch === '"' || ch === "'") quote = ch
      else if (ch === '(') depth += 1
      else if (ch === ')') {
        depth -= 1
        if (depth === 0) {
          closesAt = i
          break
        }
      }
    }
    if (closesAt !== expr.length - 1) return expr
    expr = expr.slice(1, -1).trim()
  }
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function splitTopLevelWord(expr: string, word: string): string[] {
  const parts: string[] = []
  let start = 0
  let depth = 0
  let bracketDepth = 0
  let quote: string | null = null
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '(') {
      depth += 1
      continue
    }
    if (ch === ')') {
      depth -= 1
      continue
    }
    if (ch === '[') {
      bracketDepth += 1
      continue
    }
    if (ch === ']') {
      bracketDepth -= 1
      continue
    }
    if (depth !== 0 || bracketDepth !== 0) continue
    if (expr.slice(i, i + word.length).toUpperCase() === word) {
      const before = i === 0 ? ' ' : expr[i - 1]!
      const after = i + word.length >= expr.length ? ' ' : expr[i + word.length]!
      if (!/[A-Za-z0-9_.)\]]/.test(before) && !/[A-Za-z0-9_.(\[]/.test(after)) {
        parts.push(expr.slice(start, i).trim())
        i += word.length - 1
        start = i + 1
      }
    }
  }
  parts.push(expr.slice(start).trim())
  return parts.filter((part) => part !== '')
}

function splitTopLevelComma(expr: string): string[] {
  const parts: string[] = []
  let start = 0
  let depth = 0
  let bracketDepth = 0
  let quote: string | null = null
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth -= 1
    else if (ch === ',' && depth === 0 && bracketDepth === 0) {
      parts.push(expr.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(expr.slice(start).trim())
  return parts
}

function unescapeFormulaString(value: string): string {
  return value.replace(/\\([\s\S])/g, (_match, char: string) => (char === 'n' ? '\n' : char === 't' ? '\t' : char))
}

function parseFormulaLiteral(raw: string): string {
  const text = raw.trim()
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    const inner = text.slice(1, -1)
    // Reject an unterminated quote hidden inside the literal (e.g. "a" OR "b").
    return unescapeFormulaString(inner)
  }
  if (/^(true|false)$/i.test(text)) return text.toLowerCase()
  if (/^TODAY\(\)$/i.test(text)) return 'Today'
  if (/^YESTERDAY\(\)$/i.test(text)) return 'Yesterday'
  if (/^TOMORROW\(\)$/i.test(text)) return 'Tomorrow'
  if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) return text
  throw new Error(`filter_formula 的值无法解析：${raw}（支持带引号字符串、数字、true/false、TODAY()/YESTERDAY()/TOMORROW()）`)
}

function parseFormulaCondition(expr: string): BitableFilterCondition {
  const text = stripOuterParens(expr)
  let match = /^CurrentValue\.\[(.+?)\]\s*\.contains\(\s*(["'])([\s\S]*)\2\s*\)$/i.exec(text)
  if (match) {
    const field = match[1]!.trim()
    if (field === '') throw new Error('filter_formula 的字段名不能为空')
    return { field_name: field, operator: 'contains', value: [unescapeFormulaString(match[3]!)] }
  }
  match = /^CurrentValue\.\[(.+?)\]\s*(>=|<=|!=|<>|==|=|>|<)\s*([\s\S]+)$/.exec(text)
  if (!match) {
    throw new Error(`filter_formula 无法解析为官方 filter.conditions：${text}（支持 CurrentValue.[字段] 比较、.contains(...) 与单一 AND/OR；复杂条件请改用 filter_conditions）`)
  }
  const field = match[1]!.trim()
  if (field === '') throw new Error('filter_formula 的字段名不能为空')
  return { field_name: field, operator: FORMULA_OPERATORS[match[2]!]!, value: [parseFormulaLiteral(match[3]!)] }
}

interface ParsedFormula {
  conjunction: 'and' | 'or' | null
  conditions: BitableFilterCondition[]
}

function parseFormulaExpression(text: string): ParsedFormula {
  const expr = stripOuterParens(text)
  if (expr === '') throw new Error('filter_formula 不能为空')
  const fn = /^(AND|OR)\s*\(/i.exec(expr)
  if (fn) {
    const openIndex = expr.indexOf('(', fn[0].length - 1)
    if (openIndex !== -1 && findMatchingParen(expr, openIndex) === expr.length - 1) {
      const conjunction = fn[1]!.toLowerCase() as 'and' | 'or'
      const args = splitTopLevelComma(expr.slice(openIndex + 1, -1)).filter((arg) => arg !== '')
      if (args.length === 0) throw new Error('filter_formula 的 AND/OR 函数参数不能为空')
      const conditions: BitableFilterCondition[] = []
      for (const arg of args) {
        const parsed = parseFormulaExpression(arg)
        if (parsed.conjunction !== null && parsed.conjunction !== conjunction) {
          throw new Error('filter_formula 混用 AND/OR 嵌套无法用单一 conjunction 表示，请改用 filter_conditions 官方结构化筛选')
        }
        conditions.push(...parsed.conditions)
      }
      return { conjunction, conditions }
    }
  }
  const orParts = splitTopLevelWord(expr, 'OR')
  if (orParts.length > 1) {
    if (splitTopLevelWord(expr, 'AND').length > 1) {
      throw new Error('filter_formula 混用 AND/OR 无法用单一 conjunction 表示，请改用 filter_conditions 官方结构化筛选')
    }
    const conditions: BitableFilterCondition[] = []
    for (const part of orParts) {
      const parsed = parseFormulaExpression(part)
      if (parsed.conjunction !== null && parsed.conjunction !== 'or') {
        throw new Error('filter_formula 混用 AND/OR 嵌套无法用单一 conjunction 表示，请改用 filter_conditions 官方结构化筛选')
      }
      conditions.push(...parsed.conditions)
    }
    return { conjunction: 'or', conditions }
  }
  const andParts = splitTopLevelWord(expr, 'AND')
  if (andParts.length > 1) {
    const conditions: BitableFilterCondition[] = []
    for (const part of andParts) {
      const parsed = parseFormulaExpression(part)
      if (parsed.conjunction !== null && parsed.conjunction !== 'and') {
        throw new Error('filter_formula 混用 AND/OR 嵌套无法用单一 conjunction 表示，请改用 filter_conditions 官方结构化筛选')
      }
      conditions.push(...parsed.conditions)
    }
    return { conjunction: 'and', conditions }
  }
  return { conjunction: null, conditions: [parseFormulaCondition(expr)] }
}

/**
 * Parse the legacy `CurrentValue.[字段]` formula syntax into the official
 * `filter.conditions` structure ({field_name, operator, value[]}).
 */
export function parseFilterFormula(formula: string): BitableFilter {
  const parsed = parseFormulaExpression(formula.trim())
  return { conjunction: parsed.conjunction ?? 'and', conditions: parsed.conditions }
}

export function resolveBitableFilter(config: Pick<BitableReadConfig, 'filter_formula' | 'filter_conditions' | 'filter_conjunction'>): BitableFilter | null {
  if (config.filter_conjunction !== undefined && config.filter_conjunction !== 'and' && config.filter_conjunction !== 'or') {
    throw new Error('filter_conjunction 只支持 and 或 or')
  }
  const formula = typeof config.filter_formula === 'string' ? config.filter_formula.trim() : ''
  if (config.filter_conditions !== undefined && config.filter_conditions !== null) {
    if (!Array.isArray(config.filter_conditions)) throw new Error('filter_conditions 必须是条件对象数组')
    if (config.filter_conditions.length > 0) {
      if (formula !== '') throw new Error('filter_conditions 与 filter_formula 不能同时使用；请优先使用 filter_conditions 官方结构化筛选')
      return normalizeStructuredFilter(config.filter_conditions, config.filter_conjunction ?? 'and')
    }
  }
  if (formula !== '') return parseFilterFormula(formula)
  return null
}

export function bitableOutputsFromConfig(config: unknown): string[] {
  const format = isPlainObject(config) && config.output_format === 'table' ? 'table' : 'records'
  const raw = isPlainObject(config) && typeof config.output_key === 'string' && config.output_key.trim() !== ''
    ? config.output_key.trim()
    : (format === 'table' ? 'rows' : 'records')
  if (format === 'table') return [...new Set([raw, 'columns', 'rowcount', 'record_count', `${raw}_count`, 'rows_affected'])]
  return [...new Set([raw, 'record_count', `${raw}_count`, 'rows_affected'])]
}

interface BitableRunContext {
  signal: AbortSignal
  logger: { info(message: string): void }
}

export const bitableReadNode: NodeDefinition<BitableReadConfig, BitableReadOutput> = {
  code: 'feishu.bitable_read',
  category: CATEGORY,
  displayName: '读取飞书多维表格',
  description: '按条件分页读取飞书多维表格记录，支持 field_names、filter_conditions（官方结构化 filter）/filter_formula（兼容解析）、max_records 与自定义 output_key；凭据取环境变量 EPS_FEISHU_APP_ID / EPS_FEISHU_APP_SECRET，测试通道正常执行读取',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputsFromConfig: bitableOutputsFromConfig,
  sideEffects: false,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '读取飞书多维表格配置',
    required: ['app_token', 'table_id'],
    properties: {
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
      field_names: {
        type: 'array',
        items: { type: 'string' },
        default: [],
        title: '字段名列表',
        description: '只读取这些字段名；为空数组时读取全部字段',
        'x-help': '只读取这些列名（逗号分隔）；留空读取全部。',
      },
      filter_formula: {
        type: 'string',
        default: '',
        title: '旧版筛选公式（兼容）',
        description: '兼容旧版 CurrentValue.[字段] 公式（如 CurrentValue.[状态]="启用"、CurrentValue.[数量]>1、.contains("x")、单一 AND/OR）；会解析为官方 filter.conditions [{field_name,operator,value}]，混用 AND/OR、嵌套或复杂公式请改用 filter_conditions；与 filter_conditions 同时非空时报错',
        'x-help': '旧版公式解析为官方条件，如 CurrentValue.[状态]="进行中"',
        placeholder: 'CurrentValue.[状态]="进行中"',
      },
      filter_conditions: {
        type: 'array',
        items: { type: 'object' },
        default: [],
        title: '结构化筛选条件',
        description: '官方 POST records/search 的 filter.conditions：[{ field_name, operator, value }]；operator 支持 is/isNot/contains/doesNotContain/isEmpty/isNotEmpty/isGreater/isGreaterEqual/isLess/isLessEqual；value 为字符串数组（数字/布尔会转字符串；isEmpty/isNotEmpty 不填或传 []）；与 filter_formula 互斥',
        'x-help': '官方结构化筛选 [{field_name,operator,value}]；优先于公式。',
      },
      filter_conjunction: {
        type: 'string',
        enum: ['and', 'or'],
        default: 'and',
        title: '筛选条件组合',
        description: 'filter_conditions 之间的逻辑连接：and=全部满足，or=任一满足（对应官方 filter.conjunction）',
        'x-help': '结构化条件的逻辑连接：and=全部满足，or=任一满足。',
      },
      max_records: {
        type: 'integer',
        minimum: 1,
        maximum: 100000,
        default: 5000,
        title: '最大记录数',
        description: '最多读取的记录条数（1–100000，默认 5000）；达到上限后停止分页',
        'x-help': '最多读取记录数，默认 5000，范围 1–100000；达到上限停止分页。',
      },
      output_key: {
        type: 'string',
        minLength: 1,
        default: 'records',
        title: '记录输出键',
        description: '记录数组在输出中的键名（默认 records；output_format=table 时默认 rows）；不能使用保留键 record_count/rows_affected（table 模式还包括 columns/rowcount）',
        'x-help': '记录数组输出键名；不可用 record_count/rows_affected 等保留键。',
      },
      output_format: {
        type: 'string',
        enum: ['records', 'table'],
        default: 'records',
        title: '输出格式',
        description: 'records：保留 {record_id, fields} 包装（默认）；table：输出 rows 为扁平字段对象数组，并输出 columns 列名并集与 rowcount，可直接作为 feishu.bitable_write 的 rows',
        'x-help': 'records=保留记录包装；table=输出 rows/columns 表格式对象数组。',
      },
    },
  },
  docs: [
    '## 读取飞书多维表格（feishu.bitable_read）',
    '',
    '按条件分页读取飞书多维表格记录。使用 Node.js 内置 `fetch` 直接调用飞书开放平台接口，不依赖第三方 SDK。',
    '',
    '### 凭据（环境变量）',
    '- `EPS_FEISHU_APP_ID`、`EPS_FEISHU_APP_SECRET`：飞书自建应用凭据，缺任一时调用报清晰错误。',
    '- `EPS_FEISHU_BASE_URL`：可选，默认 `https://open.feishu.cn`。',
    '- `tenant_access_token` 在进程内按应用缓存（有效期提前 60 秒刷新，最小 1 秒）。',
    '',
    '### 配置',
    '- `app_token`、`table_id`（必填）：多维表格 app_token 与数据表 table_id。',
    '- `field_names`（默认 []）：只读取的字段名列表；为空时不传。',
    '- `filter_conditions`（默认 []）：官方结构化筛选条件数组 `[{ field_name, operator, value }]`，与 `filter_conjunction`（`and`/`or`，默认 `and`）一起发送为 `filter: { conjunction, conditions }`。operator 按飞书《记录筛选参数填写说明》支持 `is`/`isNot`/`contains`/`doesNotContain`/`isEmpty`/`isNotEmpty`/`isGreater`/`isGreaterEqual`/`isLess`/`isLessEqual`；`value` 为字符串数组（数字/布尔会转字符串；`isEmpty`/`isNotEmpty` 归一化为 `[]`）。',
    '- `filter_formula`（默认 ""，兼容旧配置）：解析旧版 `CurrentValue.[字段]` 公式为同一官方结构，支持 `= == != <> > >= < <=`、`.contains("...")`、单一 `AND`/`OR`（含 `AND(...)`/`OR(...)` 函数形式）与字面量字符串/数字/true/false/`TODAY()`/`YESTERDAY()`/`TOMORROW()`；混用嵌套 AND/OR 或无法解析的表达式直接报错并提示改用 `filter_conditions`。`filter_conditions` 与 `filter_formula` 不能同时非空。',
    '- `max_records`（默认 5000，1–100000）：最多读取的记录数，达到后停止分页。',
    '- `output_key`（默认 `records`；`output_format=table` 时默认 `rows`）：记录数组在输出中的键名；保留键 `record_count`、`rows_affected`（table 模式另含 `columns`、`rowcount`）不可用。',
    '- `output_format`：`records`（默认，保留 `{record_id, fields}` 包装）或 `table`（输出扁平字段对象数组 `rows`、列名并集 `columns` 与 `rowcount`，可直接交给 `feishu.bitable_write` 的 `rows`）。',
    '',
    '### 请求与分页',
    '- `POST /open-apis/bitable/v1/apps/{app_token}/tables/{table_id}/records/search`。',
    '- query：`page_size`（每页最多 500，取 `min(500, max_records - 已读取条数)`）；后续页带 `page_token`。',
    '- body：`{ field_names?, filter?: { conjunction: "and"|"or", conditions: [{ field_name, operator, value: string[] }] } }`（为空时不传对应字段）；依据飞书官方《查询记录》与《记录筛选参数填写说明》，条件对象为 `field_name/operator/value`（`filter_formula` 不再以 `{ formula }` 形式发送）。',
    '- 读取响应 `data.items`、`data.has_more`、`data.page_token`，循环直到达到 `max_records` 或无下一页（`has_more=false` / 无 `page_token` / `page_token` 重复 / 空页停止继续翻页）。',
    '',
    '### 输出',
    '- `output_format=records`：`{ [output_key]: records, record_count, [output_key]_count, rows_affected }`；`records` 元素为 `{ record_id, fields }`，`fields` 为飞书返回的字段对象（保持原始结构）。',
    '- `output_format=table`：`{ [output_key]: rows, columns, rowcount, record_count, [output_key]_count, rows_affected }`；`rows` 为扁平 `fields` 对象数组，`columns` 为各记录字段名按首次出现顺序的并集，`rowcount` 为行数。',
    '- `record_count`、`<output_key>_count`、`rows_affected` 都等于读取到的记录数；v1 不提供 `output_ref`，直接返回最多 `max_records` 条记录。',
    '',
    '### 测试通道',
    '- 纯读取节点（`sideEffects: false`）：测试通道与真实通道都正常执行读取（需要凭据并访问网络），返回相同输出。',
    '',
    '### 错误与限制',
    '- 凭据缺失、网络错误、超时、取消、非 2xx 响应或响应 `code != 0` 都会使节点失败；错误信息包含 API 名、code、msg、log_id，不包含 app secret 或 access token。',
    '- 仅支持读取（不支持写入/更新记录）；筛选为单层 `conjunction + conditions`（不支持官方 filter 的 `children` 嵌套）；公式或查找引用字段能否作为筛选条件取决于飞书接口限制；不解析字段值附件或公式。',
  ].join('\n'),
  validate(config, ctx) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => {
      issues.push({
        level: 'error',
        code: 'invalid-bitable-config',
        message,
        nodeKey: ctx.nodeKey,
        scope: 'node',
        ...(field ? { field } : {}),
      })
    }
    if (typeof config.app_token !== 'string' || config.app_token.trim() === '') push('app_token 必须是非空字符串', 'app_token')
    if (typeof config.table_id !== 'string' || config.table_id.trim() === '') push('table_id 必须是非空字符串', 'table_id')
    const maxRecords = config.max_records ?? 5000
    if (typeof maxRecords !== 'number' || !Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > 100000) {
      push('max_records 必须是 1–100000 的整数', 'max_records')
    }
    if (config.output_format !== undefined && config.output_format !== 'records' && config.output_format !== 'table') {
      push('output_format 只支持 records 或 table', 'output_format')
    }
    if (config.output_key !== undefined && (typeof config.output_key !== 'string' || config.output_key.trim() === '')) {
      push('output_key 必须是非空字符串', 'output_key')
    }
    const format = config.output_format === 'table' ? 'table' : 'records'
    const key = typeof config.output_key === 'string' && config.output_key.trim() !== '' ? config.output_key.trim() : (format === 'table' ? 'rows' : 'records')
    if ((format === 'table' ? RESERVED_OUTPUT_KEYS_TABLE : RESERVED_OUTPUT_KEYS_RECORDS).includes(key)) {
      push(`output_key 不能使用保留键: ${key}`, 'output_key')
    }
    if (config.field_names !== undefined && (!Array.isArray(config.field_names) || config.field_names.some((item) => typeof item !== 'string'))) {
      push('field_names 必须是字符串数组', 'field_names')
    }
    if (config.filter_conjunction !== undefined && config.filter_conjunction !== 'and' && config.filter_conjunction !== 'or') {
      push('filter_conjunction 只支持 and 或 or', 'filter_conjunction')
    }
    const formulaText = typeof config.filter_formula === 'string' ? config.filter_formula.trim() : ''
    const hasStructuredFilter = Array.isArray(config.filter_conditions) && config.filter_conditions.length > 0
    if (config.filter_formula !== undefined && typeof config.filter_formula !== 'string') {
      push('filter_formula 必须是字符串', 'filter_formula')
    } else if (formulaText !== '' && !formulaText.includes('${')) {
      try {
        parseFilterFormula(formulaText)
      } catch (error) {
        push(errorMessage(error), 'filter_formula')
      }
    }
    if (config.filter_conditions !== undefined) {
      if (!Array.isArray(config.filter_conditions)) {
        push('filter_conditions 必须是条件对象数组 [{ field_name, operator, value }]', 'filter_conditions')
      } else {
        try {
          normalizeStructuredFilter(config.filter_conditions, config.filter_conjunction ?? 'and', true)
        } catch (error) {
          push(errorMessage(error), 'filter_conditions')
        }
      }
    }
    if (hasStructuredFilter && formulaText !== '') {
      push('filter_conditions 与 filter_formula 不能同时使用；请优先使用 filter_conditions 官方结构化筛选', 'filter_formula')
    }
    return issues
  },
  async execute(input, ctx): Promise<BitableReadOutput> {
    const config = input.config ?? ({} as BitableReadConfig)
    const appToken = typeof config.app_token === 'string' ? config.app_token.trim() : ''
    const tableId = typeof config.table_id === 'string' ? config.table_id.trim() : ''
    if (appToken === '') throw new Error('feishu.bitable_read 需要非空的 app_token')
    if (tableId === '') throw new Error('feishu.bitable_read 需要非空的 table_id')
    const maxRecordsRaw = config.max_records ?? 5000
    if (typeof maxRecordsRaw !== 'number' || !Number.isInteger(maxRecordsRaw) || maxRecordsRaw < 1 || maxRecordsRaw > 100000) {
      throw new Error('feishu.bitable_read 的 max_records 必须是 1–100000 的整数')
    }
    const maxRecords = maxRecordsRaw
    const outputFormat = config.output_format === 'table' ? 'table' : 'records'
    const outputKey = typeof config.output_key === 'string' && config.output_key.trim() !== ''
      ? config.output_key.trim()
      : (outputFormat === 'table' ? 'rows' : 'records')
    if ((outputFormat === 'table' ? RESERVED_OUTPUT_KEYS_TABLE : RESERVED_OUTPUT_KEYS_RECORDS).includes(outputKey)) {
      throw new Error(`feishu.bitable_read 的 output_key 不能使用保留键: ${outputKey}`)
    }
    const fieldNames = Array.isArray(config.field_names) ? config.field_names.filter((item): item is string => typeof item === 'string' && item !== '') : []
    const body: Record<string, unknown> = {}
    if (fieldNames.length > 0) body.field_names = fieldNames
    const filter = resolveBitableFilter(config)
    if (filter !== null) body.filter = filter

    const records: BitableRecord[] = []
    let pageToken: string | undefined
    const seenTokens = new Set<string>()
    for (;;) {
      if (records.length >= maxRecords) break
      const pageSize = Math.min(PAGE_SIZE_LIMIT, maxRecords - records.length)
      const query: Record<string, string | number> = { page_size: pageSize }
      if (pageToken !== undefined && pageToken !== '') query.page_token = pageToken
      const response = await feishuRequest<{ data?: { items?: unknown; has_more?: unknown; page_token?: unknown } }>({
        apiName: '读取多维表格',
        method: 'POST',
        path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/search`,
        query,
        body,
        signal: ctx.signal,
        idempotent: true,
      })
      const data = isPlainObject(response.data) ? response.data : {}
      const items = Array.isArray(data.items) ? data.items : []
      for (const item of items) {
        if (records.length >= maxRecords) break
        if (!isPlainObject(item)) continue
        const recordId = typeof item.record_id === 'string' ? item.record_id : item.record_id === undefined || item.record_id === null ? '' : String(item.record_id)
        const fields = isPlainObject(item.fields) ? item.fields : {}
        records.push({ record_id: recordId, fields })
      }
      if (items.length === 0) break
      const hasMore = data.has_more === true
      const nextToken = typeof data.page_token === 'string' ? data.page_token : ''
      if (!hasMore || nextToken === '' || nextToken === pageToken || seenTokens.has(nextToken)) break
      seenTokens.add(nextToken)
      pageToken = nextToken
    }
    ctx.logger.info(`读取多维表格 ${appToken}/${tableId}，共 ${records.length} 条记录`)
    const output: BitableReadOutput = {}
    if (outputFormat === 'table') {
      const rows = records.map((record) => record.fields)
      const columns: string[] = []
      const seen = new Set<string>()
      for (const row of rows) {
        for (const key of Object.keys(row)) {
          if (!seen.has(key)) {
            seen.add(key)
            columns.push(key)
          }
        }
      }
      output[outputKey] = rows
      output.columns = columns
      output.rowcount = rows.length
    } else {
      output[outputKey] = records
    }
    output.record_count = records.length
    output[`${outputKey}_count`] = records.length
    output.rows_affected = records.length
    return output
  },
}
