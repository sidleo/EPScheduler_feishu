/**
 * Live Feishu OpenAPI contract / stress tests.
 *
 * These tests are env-gated and NEVER run in the normal suite:
 *   EPS_FEISHU_LIVE_TEST=1 \
 *   EPS_FEISHU_APP_ID=<app id> EPS_FEISHU_APP_SECRET=<app secret> \
 *   pnpm test:live
 *
 * Safety:
 * - Creates exactly one temporary Base named `EPScheduler-LiveTest-<timestamp>-<random>`.
 * - Every record write/read goes through feishu.bitable_write / feishu.bitable_read
 *   against that Base's own table only.
 * - Cleanup runs in `finally`, verifies the Base name before deleting it by its
 *   captured app_token via Drive DELETE (type=bitable), then confirms the Base is gone.
 * - Credentials come only from EPS_FEISHU_APP_ID / EPS_FEISHU_APP_SECRET and are never logged.
 */
import { describe, expect, it } from 'vitest'
import { bitableReadNode, bitableWriteNode } from '../src/index.js'
import { clearTokenCache, feishuRequest } from '../src/client.js'
import { toTimestamp } from '../src/bitable-write.js'
import { isBaseDeletedError } from './live-helpers.js'

const LIVE = process.env.EPS_FEISHU_LIVE_TEST === '1'
const BASE_NAME_PREFIX = 'EPScheduler-LiveTest-'
const TEST_TIMEOUT_MS = 300_000

function decodeText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (item && typeof item === 'object' && 'text' in item) return decodeText((item as { text?: unknown }).text)
        return decodeText(item)
      })
      .join('')
  }
  if (typeof value === 'object' && 'text' in value) return decodeText((value as { text?: unknown }).text)
  return String(value)
}

function decodeTags(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (item && typeof item === 'object' && 'text' in item) return decodeText((item as { text?: unknown }).text)
        return String(item)
      })
      .map((item) => item.trim())
      .filter((item) => item !== '')
      .sort()
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '')
      .sort()
  }
  return []
}

function decodeLink(value: unknown): string {
  if (value && typeof value === 'object' && 'link' in value) return String((value as { link?: unknown }).link ?? '')
  if (typeof value === 'string') return value
  return ''
}

function decodeBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return ['true', '1', 'yes', 'y', '是'].includes(value.trim().toLowerCase())
  return false
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function appPath(appToken: string): string {
  return `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}`
}

const liveLogger = {
  info(message: string): void {
    if (process.env.EPS_FEISHU_LIVE_VERBOSE === '1') console.info(`[live] ${message}`)
  },
}

async function executeWrite(config: Record<string, unknown>): Promise<Record<string, any>> {
  return (await bitableWriteNode.execute({ config } as any, {
    signal: new AbortController().signal,
    logger: liveLogger,
  } as any)) as Record<string, any>
}

async function executeRead(config: Record<string, unknown>): Promise<Record<string, any>> {
  return (await bitableReadNode.execute({ config } as any, {
    signal: new AbortController().signal,
    logger: liveLogger,
  } as any)) as Record<string, any>
}

async function expectRejected(promise: Promise<unknown>, pattern: RegExp): Promise<Error> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught, `期望请求失败并匹配 ${pattern}`).toBeInstanceOf(Error)
  expect((caught as Error).message).toMatch(pattern)
  return caught as Error
}

describe.skipIf(!LIVE)('feishu live API contract (temporary Base only)', () => {
  it(
    'covers template rows, 1200-row full write, 650-row replace, incremental, read-back round-trip, filters, table output, rejections and allow_empty clear',
    async () => {
      if (!process.env.EPS_FEISHU_APP_ID?.trim() || !process.env.EPS_FEISHU_APP_SECRET?.trim()) {
        throw new Error('EPS_FEISHU_LIVE_TEST=1 时需要设置 EPS_FEISHU_APP_ID 与 EPS_FEISHU_APP_SECRET（不要把凭据写入仓库）')
      }
      clearTokenCache()

      const baseName = `${BASE_NAME_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      let appToken: string | undefined
      let tableId: string | undefined

      async function readAllRecords(): Promise<Array<{ record_id: string; fields: Record<string, unknown> }>> {
        if (!appToken || !tableId) throw new Error('测试 Base/数据表尚未创建')
        const output = await executeRead({
          app_token: appToken,
          table_id: tableId,
          max_records: 5000,
          output_format: 'records',
        })
        return output.records as Array<{ record_id: string; fields: Record<string, unknown> }>
      }

      async function waitForRecordCount(expected: number, timeoutMs = 20_000): Promise<Array<{ record_id: string; fields: Record<string, unknown> }>> {
        const startedAt = Date.now()
        let lastError: unknown
        for (;;) {
          try {
            const records = await readAllRecords()
            if (records.length === expected) return records
            lastError = new Error(`等待记录数 ${expected} 超时，当前 ${records.length}`)
          } catch (error) {
            lastError = error
          }
          if (Date.now() - startedAt >= timeoutMs) throw lastError
          await sleep(500)
        }
      }

      function recordByTitle(
        records: Array<{ record_id: string; fields: Record<string, unknown> }>,
        title: string,
      ): Record<string, unknown> {
        const matches = records.filter((record) => decodeText(record.fields['标题']) === title)
        expect(matches, `标题 ${title} 应唯一存在`).toHaveLength(1)
        return matches[0]!.fields
      }

      async function cleanupBase(): Promise<void> {
        const token = appToken
        if (!token) return
        if (!baseName.startsWith(BASE_NAME_PREFIX)) throw new Error(`拒绝清理非测试 Base 名称: ${baseName}`)
        let exists = true
        try {
          const meta = await feishuRequest<{ data?: { app?: { name?: string } } }>({
            apiName: '读取临时测试多维表格元数据',
            method: 'GET',
            path: appPath(token),
          })
          const actualName = meta?.data?.app?.name
          if (actualName !== baseName) {
            throw new Error(`拒绝删除名称不匹配的 Base：期望 ${baseName}，实际 ${String(actualName)}（app_token=${token}）`)
          }
        } catch (error) {
          if (isBaseDeletedError(error)) exists = false
          else throw error
        }
        if (exists) {
          try {
            await feishuRequest({
              apiName: '删除临时测试多维表格',
              method: 'DELETE',
              path: `/open-apis/drive/v1/files/${encodeURIComponent(token)}`,
              query: { type: 'bitable' },
            })
          } catch (error) {
            if (!isBaseDeletedError(error)) throw error
          }
        }
        const deadline = Date.now() + 15_000
        for (;;) {
          try {
            const info = await feishuRequest<{ data?: { app?: unknown } }>({
              apiName: '确认临时测试多维表格状态',
              method: 'GET',
              path: appPath(token),
            })
            if (info?.data?.app) {
              if (Date.now() >= deadline) {
                throw new Error(`临时测试多维表格仍可访问，疑似删除未生效：app_token=${token} name=${baseName}`)
              }
              await sleep(500)
              continue
            }
            throw new Error(`删除确认异常：接口仍返回成功但缺少 app 数据（app_token=${token}）`)
          } catch (error) {
            if (isBaseDeletedError(error)) return
            if (error instanceof Error && (error.message.includes('仍可访问') || error.message.includes('删除确认异常'))) throw error
            if (Date.now() >= deadline) throw error
            await sleep(500)
          }
        }
      }

      let bodyError: unknown
      let cleanupError: unknown
      try {
        try {
          // 1) 只创建本测试自己的临时 Base 与数据表/字段。
          const created = await feishuRequest<{ data?: { app?: { app_token?: string; default_table_id?: string } } }>({
            apiName: '创建临时测试多维表格',
            method: 'POST',
            path: '/open-apis/bitable/v1/apps',
            body: { name: baseName, time_zone: 'Asia/Shanghai' },
          })
          appToken = created?.data?.app?.app_token
          if (typeof appToken !== 'string' || appToken === '') {
            throw new Error('创建临时测试多维表格响应缺少 app_token')
          }
          const tableResponse = await feishuRequest<{ data?: { table_id?: string } }>({
            apiName: '创建临时测试数据表',
            method: 'POST',
            path: `${appPath(appToken)}/tables`,
            body: {
              table: {
                name: 'LiveTestTable',
                default_view_name: 'LiveTestView',
                fields: [
                  { field_name: '标题', type: 1 },
                  { field_name: '数量', type: 2 },
                  { field_name: '日期', type: 5 },
                  { field_name: '完成', type: 7 },
                  {
                    field_name: '标签',
                    type: 4,
                    ui_type: 'MultiSelect',
                    property: { options: [{ name: 'A', color: 0 }, { name: 'B', color: 1 }, { name: 'C', color: 2 }] },
                  },
                  { field_name: '链接', type: 15 },
                ],
              },
            },
          })
          tableId = tableResponse?.data?.table_id
          if (typeof tableId !== 'string' || tableId === '') {
            throw new Error('创建临时测试数据表响应缺少 table_id')
          }
          const baseConfig = () => ({ app_token: appToken!, table_id: tableId! })

          // 2) 模板行（以 JSON 字符串形式模拟上游模板解析结果），随后被 1200 行全量写入清空。
          const templateRows = Array.from({ length: 5 }, (_, index) => {
            const n = index + 1
            return {
              标题: `模板-${n}`,
              数量: n * 10,
              日期: `2026-01-0${n}`,
              完成: n % 2 === 0,
              标签: n % 2 === 0 ? 'A,B' : 'C',
              链接: `https://example.com/template/${n}`,
            }
          })
          const templateOut = await executeWrite({
            ...baseConfig(),
            rows: JSON.stringify(templateRows),
            write_mode: 'full',
            expect_rows: templateRows.length,
          })
          expect(templateOut).toMatchObject({ written_count: 5, deleted_count: 0, rows_affected: 5, write_mode: 'full' })
          expect((await waitForRecordCount(5)).length).toBe(5)

          // 3) 全量写入 1200 行（客户端按 500 条分片创建），读取 1200 行。
          const buildRows = (count: number, quantity: (n: number) => number, date: string) =>
            Array.from({ length: count }, (_, index) => {
              const n = index + 1
              return {
                标题: `行-${String(n).padStart(4, '0')}`,
                数量: quantity(n),
                日期: date,
                完成: n % 2 === 0,
                标签: n % 2 === 0 ? 'A,B' : 'C',
                链接: `https://example.com/${n}`,
              }
            })
          const rows1200 = buildRows(1200, (n) => n, '2026-02-01')
          const fullOut = await executeWrite({
            ...baseConfig(),
            rows: rows1200,
            write_mode: 'full',
            expect_rows: 1200,
          })
          expect(fullOut).toMatchObject({ written_count: 1200, deleted_count: 5, rows_affected: 1200, write_mode: 'full' })
          const records1200 = await waitForRecordCount(1200)
          expect(new Set(records1200.map((record) => decodeText(record.fields['标题']))).size).toBe(1200)
          expect(decodeText(recordByTitle(records1200, '行-0001')['标题'])).toBe('行-0001')

          // 4) 全量替换 650 行（删除 1200 条旧记录）。
          const rows650 = buildRows(650, (n) => n * 2, '2026-02-02')
          const replaceOut = await executeWrite({
            ...baseConfig(),
            rows: rows650,
            write_mode: 'full',
            expect_rows: 650,
          })
          expect(replaceOut).toMatchObject({ written_count: 650, deleted_count: 1200, rows_affected: 650, write_mode: 'full' })
          const records650 = await waitForRecordCount(650)
          expect(new Set(records650.map((record) => decodeText(record.fields['标题']))).size).toBe(650)
          expect(Number(recordByTitle(records650, '行-0001')['数量'])).toBe(2)

          // 5) 增量更新 2 条 + 新增 1 条（update_keys 命中旧记录后替换）。
          const incrementalRows = [
            { 标题: '行-0001', 数量: 9999, 日期: '2026-03-01', 完成: true, 标签: 'A', 链接: 'https://example.com/updated/1' },
            { 标题: '行-0002', 数量: 8888, 日期: '2026-03-02', 完成: false, 标签: 'B,C', 链接: 'https://example.com/updated/2' },
            { 标题: '新增-0001', 数量: 1, 日期: '2026-03-03', 完成: true, 标签: 'C', 链接: 'https://example.com/new/1' },
          ]
          const incrementalOut = await executeWrite({
            ...baseConfig(),
            rows: incrementalRows,
            write_mode: 'incremental',
            update_keys: ['标题'],
            expect_rows: 3,
          })
          expect(incrementalOut).toMatchObject({ written_count: 3, deleted_count: 2, rows_affected: 3, write_mode: 'incremental' })
          const afterIncremental = await waitForRecordCount(651)
          expect(decodeText(recordByTitle(afterIncremental, '行-0001')['标题'])).toBe('行-0001')
          expect(Number(recordByTitle(afterIncremental, '行-0001')['数量'])).toBe(9999)
          expect(Number(recordByTitle(afterIncremental, '行-0002')['数量'])).toBe(8888)
          expect(Number(recordByTitle(afterIncremental, '新增-0001')['数量'])).toBe(1)
          expect(Number(recordByTitle(afterIncremental, '行-0003')['数量'])).toBe(6)

          // 6) table 输出（扁平对象数组 + columns + rowcount），并把读回结构（富文本/多选/URL/日期/复选框等）原样回写到写入节点。
          const tableOut = await executeRead({
            ...baseConfig(),
            output_format: 'table',
            max_records: 5000,
          })
          expect(tableOut.rowcount).toBe(651)
          expect(tableOut.record_count).toBe(651)
          expect(tableOut.rows_count).toBe(651)
          expect(tableOut.rows_affected).toBe(651)
          expect(Array.isArray(tableOut.rows)).toBe(true)
          expect(tableOut.rows).toHaveLength(651)
          for (const column of ['标题', '数量', '日期', '完成', '标签', '链接']) {
            expect(tableOut.columns).toContain(column)
          }
          const rawRow2 = (tableOut.rows as Array<Record<string, unknown>>).find((row) => decodeText(row['标题']) === '行-0002')
          expect(rawRow2, 'table 输出应包含 行-0002').toBeTruthy()
          expect(Array.isArray(rawRow2!['标签']), '多选字段读回应为数组').toBe(true)
          expect(decodeTags(rawRow2!['标签'])).toEqual(['B', 'C'])

          const roundTripOut = await executeWrite({
            ...baseConfig(),
            rows: tableOut.rows,
            write_mode: 'full',
            expect_rows: 651,
          })
          expect(roundTripOut).toMatchObject({ written_count: 651, deleted_count: 651, rows_affected: 651, write_mode: 'full' })
          const afterRoundTrip = await waitForRecordCount(651)
          const roundTrip1 = recordByTitle(afterRoundTrip, '行-0001')
          expect(Number(roundTrip1['数量'])).toBe(9999)
          expect(decodeBoolean(roundTrip1['完成'])).toBe(true)
          expect(decodeTags(roundTrip1['标签'])).toEqual(['A'])
          expect(decodeLink(roundTrip1['链接'])).toBe('https://example.com/updated/1')
          expect(Number(roundTrip1['日期'])).toBe(toTimestamp('2026-03-01', 'Asia/Shanghai'))
          const roundTrip2 = recordByTitle(afterRoundTrip, '行-0002')
          expect(decodeTags(roundTrip2['标签'])).toEqual(['B', 'C'])
          expect(decodeBoolean(roundTrip2['完成'])).toBe(false)
          expect(decodeText(roundTrip2['标题'])).toBe('行-0002')

          // 7) filter_conditions（官方结构化）与 filter_formula（兼容解析）。
          const structuredFilter = await executeRead({
            ...baseConfig(),
            max_records: 100,
            filter_conditions: [{ field_name: '标题', operator: 'is', value: ['行-0003'] }],
          })
          expect(structuredFilter.record_count).toBe(1)
          expect(decodeText((structuredFilter.records as Array<{ fields: Record<string, unknown> }>)[0]!.fields['标题'])).toBe('行-0003')
          expect(Number((structuredFilter.records as Array<{ fields: Record<string, unknown> }>)[0]!.fields['数量'])).toBe(6)

          const formulaFilter = await executeRead({
            ...baseConfig(),
            max_records: 100,
            filter_formula: 'CurrentValue.[标题]="行-0004"',
          })
          expect(formulaFilter.record_count).toBe(1)
          expect(decodeText((formulaFilter.records as Array<{ fields: Record<string, unknown> }>)[0]!.fields['标题'])).toBe('行-0004')
          expect(Number((formulaFilter.records as Array<{ fields: Record<string, unknown> }>)[0]!.fields['数量'])).toBe(8)

          // 8) 空 rows 默认拒绝且数据不变（651 条仍在）。
          await expectRejected(
            executeWrite({ ...baseConfig(), rows: [], write_mode: 'full' }),
            /full 模式 rows 为空会清空整张数据表/,
          )
          const afterEmptyReject = await executeRead({ ...baseConfig(), max_records: 5000 })
          expect(afterEmptyReject.record_count).toBe(651)

          // 9) 非法日期拒绝且数据不变。
          await expectRejected(
            executeWrite({
              ...baseConfig(),
              rows: [{ 标题: '坏日期-0001', 数量: 1, 日期: 'not-a-date' }],
              write_mode: 'full',
            }),
            /日期值无法解析/,
          )
          const afterBadDate = await executeRead({ ...baseConfig(), max_records: 5000 })
          expect(afterBadDate.record_count).toBe(651)
          expect((afterBadDate.records as Array<{ fields: Record<string, unknown> }>).some((record) => decodeText(record.fields['标题']) === '坏日期-0001')).toBe(false)

          // 10) allow_empty=true 显式清空，随后确认 0 条。
          const cleared = await executeWrite({ ...baseConfig(), rows: [], write_mode: 'full', allow_empty: true })
          expect(cleared).toMatchObject({ written_count: 0, deleted_count: 651, rows_affected: 0, write_mode: 'full' })
          expect(await waitForRecordCount(0)).toEqual([])
        } catch (error) {
          bodyError = error
        }
      } finally {
        try {
          await cleanupBase()
        } catch (error) {
          cleanupError = error
        }
      }
      if (bodyError && cleanupError) {
        throw new AggregateError([bodyError, cleanupError], `live test 失败且临时 Base 清理失败: ${String(cleanupError)}`)
      }
      if (bodyError) throw bodyError
      if (cleanupError) throw cleanupError
    },
    TEST_TIMEOUT_MS,
  )
})
