import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearTokenCache } from '../src/client.js'
import {
  bitableWriteNode,
  buildKey,
  computeRecordsToDelete,
  convertRows,
  normKeyValue,
  toTimestamp,
  validateUpdateKeys,
} from '../src/bitable-write.js'
import { clearFeishuEnv, installFetchStub, makeHost, setFeishuEnv, type StubCall, type StubResponse } from './helpers.js'

const FIELDS_PATH = '/open-apis/bitable/v1/apps/app_1/tables/tbl_1/fields'
const SEARCH_PATH = '/open-apis/bitable/v1/apps/app_1/tables/tbl_1/records/search'
const DELETE_PATH = '/open-apis/bitable/v1/apps/app_1/tables/tbl_1/records/batch_delete'
const CREATE_PATH = '/open-apis/bitable/v1/apps/app_1/tables/tbl_1/records/batch_create'

function ok(data: unknown): StubResponse {
  return { status: 200, body: { code: 0, msg: 'ok', data } }
}

function createOk(call: StubCall): StubResponse {
  const records = Array.isArray(call.body?.records) ? call.body.records : []
  return ok({ records: records.map((_: unknown, index: number) => ({ record_id: `new_${index + 1}`, fields: {} })) })
}

function deleteOk(call: StubCall): StubResponse {
  const ids = Array.isArray(call.body?.records) ? call.body.records : []
  return ok({ records: ids.map((id: string) => ({ deleted: true, record_id: id })) })
}

async function runWrite(config: Record<string, unknown>, options: { signal?: AbortSignal; logs?: string[] } = {}) {
  const logs = options.logs ?? []
  return await bitableWriteNode.execute(
    { config } as any,
    { signal: options.signal ?? new AbortController().signal, logger: { info: (message: string) => logs.push(message) } } as any,
  )
}

beforeEach(() => {
  setFeishuEnv()
})

afterEach(() => {
  clearFeishuEnv()
  clearTokenCache()
})

describe('bitable write conversion helpers', () => {
  it('converts dates in local time, supports compact and ISO offset formats, and rejects ambiguous/invalid input', () => {
    const local = new Date(2026, 11, 23, 0, 0, 0, 0).getTime()
    expect(toTimestamp('2026-12-23')).toBe(local)
    expect(toTimestamp('20261223')).toBe(local)
    expect(toTimestamp(20261223)).toBe(local)
    expect(toTimestamp('2026/12/23')).toBe(local)
    expect(toTimestamp(20261223000000)).toBe(local)
    expect(toTimestamp('20261223000000')).toBe(local)
    expect(toTimestamp('20261223123045')).toBe(Date.UTC(2026, 11, 23, 4, 30, 45))
    expect(toTimestamp('2026-12-23T00:00:00Z')).toBe(Date.UTC(2026, 11, 23, 0, 0, 0))
    expect(toTimestamp('2026-12-23T08:00:00+08:00')).toBe(Date.UTC(2026, 11, 23, 0, 0, 0))
    expect(toTimestamp('2026-12-23T08:00:00+0800')).toBe(Date.UTC(2026, 11, 23, 0, 0, 0))
    expect(toTimestamp('2026-12-23T00:00:00-05:00')).toBe(Date.UTC(2026, 11, 23, 5, 0, 0))
    expect(toTimestamp('2026-12-23 12:30')).toBe(Date.UTC(2026, 11, 23, 4, 30, 0))
    expect(toTimestamp('13/06/2026 00:00:00')).toBe(Date.UTC(2026, 5, 12, 16, 0, 0))
    expect(toTimestamp('06/13/2026 00:00:00')).toBe(Date.UTC(2026, 5, 12, 16, 0, 0))
    expect(toTimestamp('05/06/2026 00:00:00')).toBeNull()
    expect(toTimestamp('05/06/2026')).toBeNull()
    expect(toTimestamp('2026-02-30')).toBeNull()
    expect(toTimestamp('20261323')).toBeNull()
    expect(toTimestamp(new Date(2026, 11, 23, 12, 34, 56).getTime())).toBe(new Date(2026, 11, 23, 12, 34, 56).getTime())
    expect(toTimestamp(1_700_000_000)).toBe(1_700_000_000_000)
    expect(toTimestamp(1_700_000_000_123)).toBe(1_700_000_000_123)
    expect(toTimestamp('not-a-date')).toBeNull()
    expect(toTimestamp(true)).toBeNull()
    expect(toTimestamp('')).toBeNull()
  })

  it('converts field types and drops unknown/readonly/null fields', () => {
    const fields = { name: 1, amount: 2, tags: 4, day: 5, ok: 7, users: 11, url: 15, files: 17, formula: 20, raw: 99 }
    const rows = [
      {
        name: 'A',
        amount: '1,234.5',
        tags: 'x,y',
        day: '2026-12-23',
        ok: '是',
        users: ['u1', { id: 'u2' }],
        url: 'https://example.com',
        files: ['f1', 'f2'],
        formula: 'ignored',
        raw: 'unchanged',
        missing: 'dropped',
        empty: null,
      },
    ]
    const out = convertRows(rows, fields)
    expect(out[0]).toMatchObject({
      name: 'A',
      amount: 1234.5,
      tags: ['x', 'y'],
      day: new Date(2026, 11, 23).getTime(),
      ok: true,
      users: [{ id: 'u1' }, { id: 'u2' }],
      url: { text: 'https://example.com', link: 'https://example.com' },
      files: [{ file_token: 'f1' }, { file_token: 'f2' }],
      raw: 'unchanged',
    })
    expect(out[0]).not.toHaveProperty('formula')
    expect(out[0]).not.toHaveProperty('missing')
    expect(out[0]).not.toHaveProperty('empty')
    expect(convertRows([{ amount: 'abc', tags: 'one' }], fields)[0]).toEqual({ amount: 'abc', tags: ['one'] })
  })

  it('converts Feishu read-back rich text, attachments, people and URLs into write shapes', () => {
    const fields = { title: 1, files: 17, tags: 4, users: 11, url: 15 }
    const out = convertRows(
      [
        {
          title: [{ text: 'A' }, { text: 'B' }],
          files: [{ file_token: 'ft1', name: 'x.png' }],
          tags: [{ text: 'T2' }, { text: 'T1' }],
          users: [{ id: 'ou_1', name: 'n' }],
          url: { link: 'https://x', text: 'x' },
        },
      ],
      fields,
    )
    expect(out[0]).toEqual({
      title: 'AB',
      files: [{ file_token: 'ft1' }],
      tags: ['T2', 'T1'],
      users: [{ id: 'ou_1' }],
      url: { text: 'x', link: 'https://x' },
    })
  })

  it('throws instead of silently dropping invalid dates or attachments', () => {
    expect(() => convertRows([{ day: 'not-a-date' }], { day: 5 })).toThrow(/rows\[0\].*day.*日期值无法解析/)
    expect(() => convertRows([{ day: '05/06/2026 00:00:00' }], { day: 5 })).toThrow(/rows\[0\].*day.*日期值无法解析/)
    expect(() => convertRows([{ day: 20260230 }], { day: 5 })).toThrow(/日期值无法解析/)
    expect(() => convertRows([{ files: [{ name: 'no-token' }] }], { files: 17 })).toThrow(/rows\[0\].*files.*file_token/)
  })

  it('normalizes Feishu values by field type for incremental keys', () => {
    expect(normKeyValue([{ text: 'A' }, { text: 'B' }])).toEqual(['A', 'B'])
    expect(normKeyValue('B, A', 4)).toEqual(['A', 'B'])
    expect(normKeyValue('A,B', 1)).toBe('A,B')
    expect(normKeyValue([{ text: 'A,B' }], 1)).toBe('A,B')
    expect(normKeyValue([{ text: 'A' }, { text: 'B' }], 1)).toBe('AB')
    expect(normKeyValue([{ text: 'A' }], 4)).toEqual(['A'])
    expect(normKeyValue([{ file_token: 'ft2', name: 'b' }, { file_token: 'ft1', name: 'a' }], 17)).toEqual(['ft1', 'ft2'])
    expect(normKeyValue('ft2, ft1', 17)).toEqual(['ft1', 'ft2'])
    expect(normKeyValue([{ id: 'ou_2', name: 'b' }, { id: 'ou_1', name: 'a' }], 11)).toEqual(['ou_1', 'ou_2'])
    expect(normKeyValue({ link: 'https://x', text: 'x' }, 15)).toBe('https://x')
    expect(normKeyValue('1,234.5', 2)).toBe(1234.5)
    expect(normKeyValue('TRUE', 7)).toBe(true)
    expect(normKeyValue([{ text: 'A' }])).toBe('A')
    expect(normKeyValue({ link: 'https://x', text: 'x' })).toBe('https://x')
    expect(normKeyValue(1.0)).toBe(1)
    expect(buildKey({ a: null, b: 'x' }, ['a', 'b'])).toBeNull()
  })

  it('computes only matching record ids for incremental deletion, using field types', () => {
    const records = [
      { record_id: 'r1', fields: { k: [{ text: 'A' }], v: 1 } },
      { record_id: 'r2', fields: { k: 'B', v: 2 } },
      { record_id: 'r3', fields: { k: 'A', v: 3 } },
      { record_id: 'r4', fields: { k: null, v: 4 } },
    ]
    const rows = [{ k: 'A', v: 10 }]
    expect(computeRecordsToDelete(records, rows, ['k'])).toEqual(['r1', 'r3'])
    expect(computeRecordsToDelete(records, [{ k: null }], ['k'])).toEqual([])
    const typed = [
      { record_id: 't1', fields: { k: [{ text: 'A,B' }] } },
      { record_id: 't2', fields: { k: 'B' } },
      { record_id: 't3', fields: { k: [{ text: 'A' }, { text: 'B' }] } },
      { record_id: 't4', fields: { k: 'A,B' } },
    ]
    expect(computeRecordsToDelete(typed, [{ k: 'A,B' }], ['k'], { k: 1 })).toEqual(['t1', 't4'])
    expect(computeRecordsToDelete(typed, [{ k: 'AB' }], ['k'], { k: 1 })).toEqual(['t3'])
    const attachments = [
      { record_id: 'a1', fields: { files: [{ file_token: 'ft1', name: 'x.png' }] } },
      { record_id: 'a2', fields: { files: [{ file_token: 'ft2', name: 'y.png' }] } },
    ]
    expect(computeRecordsToDelete(attachments, [{ files: ['ft2'] }], ['files'], { files: 17 })).toEqual(['a2'])
  })

  it('rejects missing, readonly and unsupported update_keys field types', () => {
    const fields = { name: 1, formula: 20, raw: 99 }
    expect(() => validateUpdateKeys(['name'], fields)).not.toThrow()
    expect(() => validateUpdateKeys(['nope'], fields)).toThrow(/不存在/)
    expect(() => validateUpdateKeys(['formula'], fields)).toThrow(/只读/)
    expect(() => validateUpdateKeys(['raw'], fields)).toThrow(/不支持/)
  })
})

describe('feishu.bitable_write node', () => {
  it('full mode reads fields/records, converts rows, creates then deletes confirmed records', async () => {
    const stub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH && call.method === 'GET') {
        return ok({ items: [{ field_name: 'name', type: 1 }, { field_name: 'amount', type: 2 }, { field_name: 'day', type: 5 }, { field_name: 'formula', type: 20 }], has_more: false })
      }
      if (call.path === SEARCH_PATH && call.method === 'POST') {
        return ok({ items: [{ record_id: 'r1', fields: { name: 'old' } }, { record_id: 'r2', fields: { name: 'old2' } }], has_more: false })
      }
      if (call.path === CREATE_PATH) return createOk(call)
      if (call.path === DELETE_PATH) return deleteOk(call)
      throw new Error(`unexpected ${call.method} ${call.path}`)
    })
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_write', {
      rows: [
        { name: 'A', amount: '1,234.5', day: '2026-12-23', formula: 'ignored', extra: 'dropped' },
        { name: 'B', amount: 7, day: null, formula: 'ignored', extra: 'dropped' },
      ],
      app_token: 'app_1',
      table_id: 'tbl_1',
      write_mode: 'full',
      expect_rows: 2,
    }, { mode: 'real' })
    expect(result.status).toBe('success')
    const output = result.output as Record<string, unknown>
    expect(output).toEqual({
      written_count: 2,
      deleted_count: 2,
      rows_affected: 2,
      table_id: 'tbl_1',
      app_token: 'app_1',
      write_mode: 'full',
    })
    expect(output).not.toHaveProperty('rows')
    const calls = stub.apiCalls()
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `GET ${FIELDS_PATH}`,
      `POST ${SEARCH_PATH}`,
      `POST ${CREATE_PATH}`,
      `POST ${DELETE_PATH}`,
    ])
    expect(calls[2]!.body).toEqual({
      records: [
        { fields: { name: 'A', amount: 1234.5, day: new Date(2026, 11, 23).getTime() } },
        { fields: { name: 'B', amount: 7 } },
      ],
    })
    expect(calls[3]!.body).toEqual({ records: ['r1', 'r2'] })
    await host.dispose()
  })

  it('incremental mode deletes only matched records and preserves unmatched ones', async () => {
    const stub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH) {
        return ok({ items: [{ field_name: 'k', type: 1 }, { field_name: 'v', type: 2 }], has_more: false })
      }
      if (call.path === SEARCH_PATH) {
        return ok({ items: [{ record_id: 'r1', fields: { k: [{ text: 'A' }], v: 1 } }, { record_id: 'r2', fields: { k: 'B', v: 2 } }, { record_id: 'r3', fields: { k: 'A', v: 3 } }], has_more: false })
      }
      if (call.path === CREATE_PATH) return createOk(call)
      if (call.path === DELETE_PATH) return deleteOk(call)
      throw new Error(`unexpected ${call.method} ${call.path}`)
    })
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_write', {
      rows: [{ k: 'A', v: 10 }],
      app_token: 'app_1',
      table_id: 'tbl_1',
      write_mode: 'incremental',
      update_keys: ['k'],
    }, { mode: 'real' })
    expect(result.status).toBe('success')
    expect(result.output).toEqual({ written_count: 1, deleted_count: 2, rows_affected: 1, table_id: 'tbl_1', app_token: 'app_1', write_mode: 'incremental' })
    const deleteCall = stub.apiCalls().find((call) => call.path === DELETE_PATH)
    expect(deleteCall?.body).toEqual({ records: ['r1', 'r3'] })
    const createCall = stub.apiCalls().find((call) => call.path === CREATE_PATH)
    expect(createCall?.body).toEqual({ records: [{ fields: { k: 'A', v: 10 } }] })
    await host.dispose()
  })

  it('stops reading existing records when a search page returns no items', async () => {
    let searchPages = 0
    const stub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH) return ok({ items: [{ field_name: 'name', type: 1 }], has_more: false })
      if (call.path === SEARCH_PATH) {
        searchPages += 1
        if (searchPages === 1) {
          return ok({ items: [{ record_id: 'r1', fields: { name: 'old' } }], has_more: true, page_token: 'p2' })
        }
        return ok({ items: [], has_more: true, page_token: 'p3' })
      }
      if (call.path === CREATE_PATH) return createOk(call)
      if (call.path === DELETE_PATH) return deleteOk(call)
      throw new Error(`unexpected ${call.path}`)
    })
    const out = await runWrite({ rows: [{ name: 'A' }], app_token: 'app_1', table_id: 'tbl_1' })
    expect(out).toMatchObject({ written_count: 1, deleted_count: 1 })
    expect(stub.apiCalls().filter((call) => call.path === SEARCH_PATH)).toHaveLength(2)
  })

  it('matches incremental text keys containing commas against rich read-back values', async () => {
    const stub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH) return ok({ items: [{ field_name: 'k', type: 1 }], has_more: false })
      if (call.path === SEARCH_PATH) {
        return ok({ items: [{ record_id: 'r1', fields: { k: [{ text: 'A,B' }] } }, { record_id: 'r2', fields: { k: 'other' } }], has_more: false })
      }
      if (call.path === CREATE_PATH) return createOk(call)
      if (call.path === DELETE_PATH) return deleteOk(call)
      throw new Error(`unexpected ${call.path}`)
    })
    await runWrite({ rows: [{ k: 'A,B' }], app_token: 'app_1', table_id: 'tbl_1', write_mode: 'incremental', update_keys: ['k'] })
    expect(stub.apiCalls().find((call) => call.path === DELETE_PATH)?.body).toEqual({ records: ['r1'] })
  })

  it('uses the configured timezone for date conversion and rejects invalid zones during validation', async () => {
    const day = new Date(2026, 11, 23)
    expect(toTimestamp('2026-01-01 00:00:00', 'Asia/Shanghai')).toBe(Date.UTC(2025, 11, 31, 16, 0, 0))
    expect(toTimestamp('2026-01-01 00:00:00', 'America/New_York')).toBe(Date.UTC(2026, 0, 1, 5, 0, 0))
    const host = await makeHost()
    const bad = await host.validateNode('feishu.bitable_write', { rows: [], app_token: 'app_1', table_id: 'tbl_1', timezone: 'Not/AZone' })
    expect(bad.some((issue) => issue.field === 'timezone')).toBe(true)
    const ok = await host.validateNode('feishu.bitable_write', { rows: [], app_token: 'app_1', table_id: 'tbl_1', timezone: 'UTC', expect_rows: 0 })
    expect(ok).toEqual([])
    void day
    await host.dispose()
  })

  it('preflights incremental update_keys before any write and refuses rows with no writable fields', async () => {
    const stub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH) {
        return ok({ items: [{ field_name: 'name', type: 1 }], has_more: false })
      }
      throw new Error(`unexpected ${call.method} ${call.path}`)
    })
    const host = await makeHost()
    const missingKey = await host.runNode('feishu.bitable_write', {
      rows: [{ name: 'A' }], app_token: 'app_1', table_id: 'tbl_1', write_mode: 'incremental', update_keys: ['nope'], expect_rows: 1,
    }, { mode: 'real' })
    expect(missingKey.status).toBe('failed')
    expect(missingKey.error).toContain('update_keys')
    const noFields = await host.runNode('feishu.bitable_write', {
      rows: [{ unknown: 'A' }], app_token: 'app_1', table_id: 'tbl_1', expect_rows: 1,
    }, { mode: 'real' })
    expect(noFields.status).toBe('failed')
    expect(stub.apiCalls().every((call) => call.path === FIELDS_PATH)).toBe(true)
    await host.dispose()
  })

  it('rejects readonly update_keys, missing/empty key values and unparseable date keys before writing', async () => {
    const stub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH) {
        if (call.method === 'GET') {
          return ok({
            items: [
              { field_name: 'formula', type: 20 },
              { field_name: 'name', type: 1 },
              { field_name: 'k', type: 1 },
              { field_name: 'day', type: 5 },
              { field_name: 'v', type: 2 },
            ],
            has_more: false,
          })
        }
      }
      throw new Error(`unexpected ${call.method} ${call.path}`)
    })
    const readonly = await runWrite({ rows: [{ formula: 'X', v: 1 }], app_token: 'app_1', table_id: 'tbl_1', write_mode: 'incremental', update_keys: ['formula'] }).catch((e) => e)
    expect(readonly).toBeInstanceOf(Error)
    expect(readonly.message).toMatch(/只读/)
    const missingValue = await runWrite({ rows: [{ k: null, v: 1 }], app_token: 'app_1', table_id: 'tbl_1', write_mode: 'incremental', update_keys: ['k'] }).catch((e) => e)
    expect(missingValue.message).toMatch(/更新键 "k" 缺失/)
    const emptyValue = await runWrite({ rows: [{ k: '', v: 1 }], app_token: 'app_1', table_id: 'tbl_1', write_mode: 'incremental', update_keys: ['k'] }).catch((e) => e)
    expect(emptyValue.message).toMatch(/更新键 "k" 缺失或转换后为空/)
    const badDate = await runWrite({ rows: [{ day: 'not-a-date', v: 1 }], app_token: 'app_1', table_id: 'tbl_1', write_mode: 'incremental', update_keys: ['day'] }).catch((e) => e)
    expect(badDate.message).toMatch(/日期值无法解析/)
    expect(stub.apiCalls().every((call) => call.path === FIELDS_PATH)).toBe(true)
  })

  it('refuses partial mixed empty rows after conversion', async () => {
    const stub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH) return ok({ items: [{ field_name: 'name', type: 1 }], has_more: false })
      throw new Error(`unexpected ${call.method} ${call.path}`)
    })
    const error = await runWrite({ rows: [{ name: 'A' }, { other: 'x' }], app_token: 'app_1', table_id: 'tbl_1' }).catch((e) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toMatch(/rows\[1\] 转换后没有任何可写入字段/)
    expect(stub.apiCalls()).toHaveLength(1)
  })

  it('rejects full-mode empty rows by default and allows explicit allow_empty or expect_rows=0', async () => {
    const host = await makeHost()
    const issues = await host.validateNode('feishu.bitable_write', { rows: [], app_token: 'app_1', table_id: 'tbl_1' })
    expect(issues.some((issue) => issue.code === 'empty_full_rows' && issue.field === 'rows')).toBe(true)
    const jsonEmpty = await host.validateNode('feishu.bitable_write', { rows: '[]', app_token: 'app_1', table_id: 'tbl_1' })
    expect(jsonEmpty.some((issue) => issue.code === 'empty_full_rows')).toBe(true)

    const stub = installFetchStub(() => {
      throw new Error('network must not be called when full empty rows are rejected')
    })
    const blocked = await host.runNode('feishu.bitable_write', { rows: [], app_token: 'app_1', table_id: 'tbl_1', min_rows: 0 }, { mode: 'test' })
    expect(blocked.status).toBe('failed')
    const dry = await bitableWriteNode.dryRun(
      { rows: [], app_token: 'app_1', table_id: 'tbl_1', min_rows: 0 } as any,
      { logger: { info() {} } } as any,
    )
    expect(dry.ok).toBe(false)
    expect(dry.message).toContain('allow_empty')
    expect(stub.apiCalls()).toHaveLength(0)
    await host.dispose()
  })

  it('allows full-mode clear only with allow_empty=true or expect_rows=0 and reports confirmed deletes', async () => {
    for (const extra of [{ allow_empty: true }, { expect_rows: 0 }]) {
      const stub = installFetchStub((call) => {
        if (call.path === FIELDS_PATH) return ok({ items: [{ field_name: 'name', type: 1 }], has_more: false })
        if (call.path === SEARCH_PATH) return ok({ items: [{ record_id: 'r1', fields: { name: 'old' } }], has_more: false })
        if (call.path === CREATE_PATH) return createOk(call)
        if (call.path === DELETE_PATH) return deleteOk(call)
        throw new Error(`unexpected ${call.path}`)
      })
      const out = await runWrite({ rows: [], app_token: 'app_1', table_id: 'tbl_1', ...extra })
      expect(out).toMatchObject({ written_count: 0, deleted_count: 1, rows_affected: 0 })
      expect(stub.apiCalls().find((call) => call.path === DELETE_PATH)?.body).toEqual({ records: ['r1'] })
    }
  })

  it('splits 501 rows into 500+1 create batches and reports created count', async () => {
    const stub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH) return ok({ items: [{ field_name: 'name', type: 1 }], has_more: false })
      if (call.path === SEARCH_PATH) return ok({ items: [], has_more: false })
      if (call.path === CREATE_PATH) return createOk(call)
      if (call.path === DELETE_PATH) return deleteOk(call)
      throw new Error(`unexpected ${call.path}`)
    })
    const rows = Array.from({ length: 501 }, (_, index) => ({ name: `n${index}` }))
    const out = await runWrite({ rows, app_token: 'app_1', table_id: 'tbl_1', expect_rows: 501 })
    expect(out).toMatchObject({ written_count: 501, deleted_count: 0, rows_affected: 501 })
    const createCalls = stub.apiCalls().filter((call) => call.path === CREATE_PATH)
    expect(createCalls.map((call) => call.body.records.length)).toEqual([500, 1])
  })

  it('rolls back created records on create failure even when the caller signal was aborted', async () => {
    const controller = new AbortController()
    const logs: string[] = []
    let createAttempt = 0
    const stub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH) return ok({ items: [{ field_name: 'name', type: 1 }], has_more: false })
      if (call.path === SEARCH_PATH) return ok({ items: [{ record_id: 'old_1', fields: { name: 'old' } }], has_more: false })
      if (call.path === CREATE_PATH) {
        createAttempt += 1
        if (createAttempt === 1) return createOk(call)
        controller.abort()
        throw new Error('socket closed')
      }
      if (call.path === DELETE_PATH) return deleteOk(call)
      throw new Error(`unexpected ${call.path}`)
    })
    const rows = Array.from({ length: 501 }, (_, index) => ({ name: `n${index}` }))
    const error = await runWrite({ rows, app_token: 'app_1', table_id: 'tbl_1', expect_rows: 501 }, { signal: controller.signal, logs }).catch((e) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toMatch(/取消|socket closed/)
    const deleteCalls = stub.apiCalls().filter((call) => call.path === DELETE_PATH)
    expect(deleteCalls).toHaveLength(1)
    expect(deleteCalls[0]!.body.records).toHaveLength(500)
    expect(deleteCalls[0]!.body.records).not.toContain('old_1')
    expect(logs.some((line) => line.includes('已回滚删除本次创建的 500 条新记录'))).toBe(true)
  })

  it('logs residual created records when compensation delete fails', async () => {
    const logs: string[] = []
    let createAttempt = 0
    const stub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH) return ok({ items: [{ field_name: 'name', type: 1 }], has_more: false })
      if (call.path === SEARCH_PATH) return ok({ items: [{ record_id: 'old_1', fields: { name: 'old' } }], has_more: false })
      if (call.path === CREATE_PATH) {
        createAttempt += 1
        if (createAttempt === 1) return createOk(call)
        return { status: 500, body: { code: 500, msg: 'create failed' } }
      }
      if (call.path === DELETE_PATH) return { status: 503, body: { code: 503, msg: 'delete down' } }
      throw new Error(`unexpected ${call.path}`)
    })
    const rows = Array.from({ length: 501 }, (_, index) => ({ name: `n${index}` }))
    const error = await runWrite({ rows, app_token: 'app_1', table_id: 'tbl_1', expect_rows: 501 }, { logs }).catch((e) => e)
    expect(error.message).toContain('批量写入多维表格记录')
    expect(stub.apiCalls().some((call) => call.path === DELETE_PATH)).toBe(true)
    expect(logs.some((line) => line.includes('回滚删除失败') && line.includes('残留 500 条新记录'))).toBe(true)
  })

  it('fails without deleting old records when batch_create omits records or returns a short response', async () => {
    for (const createResponse of [ok({}), ok({ records: [{ record_id: 'new_1', fields: {} }] })]) {
      const stub = installFetchStub((call) => {
        if (call.path === FIELDS_PATH) return ok({ items: [{ field_name: 'name', type: 1 }], has_more: false })
        if (call.path === SEARCH_PATH) return ok({ items: [{ record_id: 'r1', fields: { name: 'old' } }], has_more: false })
        if (call.path === CREATE_PATH) return createResponse
        if (call.path === DELETE_PATH) return deleteOk(call)
        throw new Error(`unexpected ${call.path}`)
      })
      const error = await runWrite({ rows: [{ name: 'A' }, { name: 'B' }], app_token: 'app_1', table_id: 'tbl_1' }).catch((e) => e)
      expect(error).toBeInstanceOf(Error)
      expect(error.message).toMatch(/records|记录数不符/)
      const deletes = stub.apiCalls().filter((call) => call.path === DELETE_PATH)
      expect(deletes.some((call) => call.body.records.includes('r1'))).toBe(false)
    }
  })

  it('reports written and confirmed-deleted counts when delete responses are not confirmed', async () => {
    const errorStub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH) return ok({ items: [{ field_name: 'name', type: 1 }], has_more: false })
      if (call.path === SEARCH_PATH) return ok({ items: [{ record_id: 'r1', fields: { name: 'old' } }], has_more: false })
      if (call.path === CREATE_PATH) return createOk(call)
      if (call.path === DELETE_PATH) return ok({ records: [{ deleted: false, record_id: 'r1' }] })
      throw new Error(`unexpected ${call.path}`)
    })
    const error = await runWrite({ rows: [{ name: 'A' }], app_token: 'app_1', table_id: 'tbl_1' }).catch((e) => e)
    expect(error.message).toContain('新记录已写入 1 条，但删除旧记录失败')
    expect(error.message).toContain('确认删除 0 条')
    expect(errorStub.apiCalls().some((call) => call.path === DELETE_PATH)).toBe(true)

    const partial = Array.from({ length: 501 }, (_, index) => `old_${index}`)
    let deleteAttempt = 0
    const partialStub = installFetchStub((call) => {
      if (call.path === FIELDS_PATH) return ok({ items: [{ field_name: 'name', type: 1 }], has_more: false })
      if (call.path === SEARCH_PATH) return ok({ items: partial.map((id) => ({ record_id: id, fields: { name: 'old' } })), has_more: false })
      if (call.path === CREATE_PATH) return createOk(call)
      if (call.path === DELETE_PATH) {
        deleteAttempt += 1
        if (deleteAttempt === 1) return deleteOk(call)
        return { status: 500, body: { code: 500, msg: 'delete failed' } }
      }
      throw new Error(`unexpected ${call.path}`)
    })
    const partialError = await runWrite({ rows: [{ name: 'A' }], app_token: 'app_1', table_id: 'tbl_1' }).catch((e) => e)
    expect(partialError.message).toContain('新记录已写入 1 条，但删除旧记录失败')
    expect(partialError.message).toContain('累计已确认删除 500 条')
    expect(partialError.message).toContain('未确认 1 条')
    expect(partialStub.apiCalls().filter((call) => call.path === DELETE_PATH)).toHaveLength(2)
  })

  it('test channel previews sorted rows without any network call and is consistent with real-run guards', async () => {
    const stub = installFetchStub(() => {
      throw new Error('network must not be called in bitable_write dryRun')
    })
    const host = await makeHost()
    const rows = [{ name: 'A' }, { name: 'B' }, { name: 'C' }]
    const okResult = await host.runNode('feishu.bitable_write', { rows, app_token: 'app_1', table_id: 'tbl_1', min_rows: 2, preview_limit: 2 }, { mode: 'test' })
    expect(okResult.status).toBe('success')
    expect(okResult.output).toMatchObject({ skipped: true, rows: 3, write_mode: 'full', app_token: 'app_1', table_id: 'tbl_1' })
    expect((okResult.output as { sample: unknown[] }).sample).toHaveLength(2)
    const failed = await host.runNode('feishu.bitable_write', { rows, app_token: 'app_1', table_id: 'tbl_1', expect_rows: 2 }, { mode: 'test' })
    expect(failed.status).toBe('failed')

    const sorted = await host.runNode('feishu.bitable_write', {
      rows: [{ a: 2 }, { a: null }, { a: 1 }, {}],
      app_token: 'app_1',
      table_id: 'tbl_1',
      sort_field: 'a',
      sort_desc: true,
      expect_rows: 4,
      preview_limit: 10,
    }, { mode: 'test' })
    expect(sorted.status).toBe('success')
    expect((sorted.output as { sample: unknown[] }).sample).toEqual([{ a: 2 }, { a: 1 }, { a: null }, {}])

    const emptyTz = await host.runNode('feishu.bitable_write', { rows: [{ a: 1 }], app_token: 'app_1', table_id: 'tbl_1', timezone: '' }, { mode: 'test' })
    expect(emptyTz.status).toBe('success')
    const incremental = await host.runNode('feishu.bitable_write', { rows: [{ a: 1 }], app_token: 'app_1', table_id: 'tbl_1', write_mode: 'incremental' }, { mode: 'test' })
    expect(incremental.status).toBe('failed')
    expect(incremental.error).toContain('update_keys')
    expect(stub.apiCalls()).toHaveLength(0)
    expect(stub.tokenCalls()).toHaveLength(0)
    await host.dispose()
  })

  it('validates incremental keys, row assertions, and rows shape', async () => {
    const host = await makeHost()
    const bad = await host.validateNode('feishu.bitable_write', { rows: '${q.data.rows}', app_token: 'app_1', table_id: 'tbl_1', write_mode: 'incremental' })
    expect(bad.some((issue) => issue.code === 'incremental_without_keys' && issue.field === 'update_keys')).toBe(true)
    expect(bad.some((issue) => issue.code === 'no_row_assert' && issue.level === 'warning')).toBe(true)
    const range = await host.validateNode('feishu.bitable_write', { rows: '${q.data.rows}', app_token: 'app_1', table_id: 'tbl_1', min_rows: 5, max_rows: 2 })
    expect(range.some((issue) => issue.code === 'bad_range')).toBe(true)
    const empty = await host.validateNode('feishu.bitable_write', { rows: '', app_token: '', table_id: '' })
    expect(empty.filter((issue) => issue.field === 'rows' || issue.field === 'app_token' || issue.field === 'table_id').length).toBeGreaterThanOrEqual(3)
    const allowed = await host.validateNode('feishu.bitable_write', { rows: [], app_token: 'app_1', table_id: 'tbl_1', allow_empty: true })
    expect(allowed.some((issue) => issue.code === 'empty_full_rows')).toBe(false)
    await host.dispose()
  })
})
