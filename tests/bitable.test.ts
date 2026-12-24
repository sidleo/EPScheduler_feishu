import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearTokenCache } from '../src/client.js'
import { bitableReadNode, parseFilterFormula } from '../src/bitable.js'
import { clearFeishuEnv, installFetchStub, makeHost, setFeishuEnv, type StubCall } from './helpers.js'

const PATH = '/open-apis/bitable/v1/apps/app_1/tables/tbl_1/records/search'

beforeEach(() => {
  setFeishuEnv()
})

afterEach(() => {
  clearFeishuEnv()
  clearTokenCache()
})

describe('feishu.bitable_read', () => {
  it('paginates with page_token/page_size, passes field_names/filter and stops at max_records', async () => {
    const pages: Record<string, unknown> = {
      '': {
        items: [
          { record_id: 'rec1', fields: { 名称: 'A', 数量: 1 } },
          { record_id: 'rec2', fields: { 名称: 'B', 数量: 2 } },
        ],
        has_more: true,
        page_token: 'p2',
      },
      p2: {
        items: [
          { record_id: 'rec3', fields: { 名称: 'C', 数量: 3 } },
          { record_id: 'rec4', fields: { 名称: 'D', 数量: 4 } },
        ],
        has_more: true,
        page_token: 'p3',
      },
    }
    const stub = installFetchStub((call) => {
      expect(call.path).toBe(PATH)
      const token = call.searchParams.get('page_token') ?? ''
      return { status: 200, body: { code: 0, msg: 'ok', data: pages[token] } }
    })
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_read', {
      app_token: 'app_1',
      table_id: 'tbl_1',
      field_names: ['名称', '数量'],
      filter_formula: 'CurrentValue.[数量]>1',
      max_records: 3,
    })
    expect(result.status).toBe('success')
    const output = result.output as Record<string, any>
    expect(Object.keys(output).sort()).toEqual(['record_count', 'records', 'records_count', 'rows_affected'])
    expect(output.record_count).toBe(3)
    expect(output.records_count).toBe(3)
    expect(output.rows_affected).toBe(3)
    expect(output.records).toEqual([
      { record_id: 'rec1', fields: { 名称: 'A', 数量: 1 } },
      { record_id: 'rec2', fields: { 名称: 'B', 数量: 2 } },
      { record_id: 'rec3', fields: { 名称: 'C', 数量: 3 } },
    ])
    const calls = stub.apiCalls()
    expect(calls).toHaveLength(2)
    expect(calls[0]!.method).toBe('POST')
    expect(calls[0]!.searchParams.get('page_size')).toBe('3')
    expect(calls[0]!.searchParams.get('page_token')).toBeNull()
    expect(calls[0]!.body).toEqual({
      field_names: ['名称', '数量'],
      filter: { conjunction: 'and', conditions: [{ field_name: '数量', operator: 'isGreater', value: ['1'] }] },
    })
    expect(calls[1]!.searchParams.get('page_size')).toBe('1')
    expect(calls[1]!.searchParams.get('page_token')).toBe('p2')
    expect(calls[1]!.body).toEqual(calls[0]!.body)
    expect(stub.tokenCalls()).toHaveLength(1)
    await host.dispose()
  })

  it('supports custom output_key, empty body and runs normally in the test channel (sideEffects=false)', async () => {
    const calls: StubCall[] = []
    installFetchStub((call) => {
      calls.push(call)
      return {
        status: 200,
        body: { code: 0, msg: 'ok', data: { items: [{ record_id: 'rec1', fields: { a: 1 } }], has_more: false } },
      }
    })
    const host = await makeHost()
    const result = await host.runNode(
      'feishu.bitable_read',
      { app_token: 'app_1', table_id: 'tbl_1', output_key: 'rows', max_records: 10 },
      { mode: 'test' },
    )
    expect(result.status).toBe('success')
    expect(result.output).toEqual({
      rows: [{ record_id: 'rec1', fields: { a: 1 } }],
      record_count: 1,
      rows_count: 1,
      rows_affected: 1,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.searchParams.get('page_size')).toBe('10')
    expect(calls[0]!.searchParams.get('page_token')).toBeNull()
    expect(calls[0]!.body).toEqual({})
    await host.dispose()
  })

  it('returns standardized flat rows and columns when output_format=table', async () => {
    installFetchStub(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { items: [
        { record_id: 'rec1', fields: { 名称: 'A', 数量: 1 } },
        { record_id: 'rec2', fields: { 名称: 'B', 备注: 'x' } },
      ], has_more: false } },
    }))
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_format: 'table' })
    expect(result.status).toBe('success')
    expect(result.output).toEqual({
      rows: [{ 名称: 'A', 数量: 1 }, { 名称: 'B', 备注: 'x' }],
      columns: ['名称', '数量', '备注'],
      rowcount: 2,
      record_count: 2,
      rows_count: 2,
      rows_affected: 2,
    })
    await host.dispose()
  })

  it('caps page_size at 500 and follows has_more until exhausted', async () => {
    let page = 0
    const stub = installFetchStub(() => {
      page += 1
      return {
        status: 200,
        body: {
          code: 0,
          msg: 'ok',
          data: { items: [{ record_id: `rec${page}`, fields: {} }], has_more: page < 2, page_token: page < 2 ? `next-${page}` : '' },
        },
      }
    })
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 1200 })
    expect(result.status).toBe('success')
    expect((result.output as Record<string, any>).record_count).toBe(2)
    const calls = stub.apiCalls()
    expect(calls).toHaveLength(2)
    expect(calls[0]!.searchParams.get('page_size')).toBe('500')
    expect(calls[1]!.searchParams.get('page_size')).toBe('500')
    expect(calls[1]!.searchParams.get('page_token')).toBe('next-1')
    await host.dispose()
  })

  it('stops when has_more is true but page_token repeats or is missing', async () => {
    let count = 0
    installFetchStub(() => {
      count += 1
      return { status: 200, body: { code: 0, msg: 'ok', data: { items: [{ record_id: `rec${count}`, fields: {} }], has_more: true, page_token: 'same' } } }
    })
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 100 })
    expect(result.status).toBe('success')
    expect((result.output as Record<string, any>).record_count).toBe(2)
    expect(count).toBe(2)
    await host.dispose()
  })

  it('validates required tokens, max_records bounds and output_key', async () => {
    const host = await makeHost()
    expect(await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1' })).toEqual([])
    expect(await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 100000 })).toEqual([])
    const badMax = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 0 })
    expect(badMax.length).toBeGreaterThan(0)
    const huge = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 100001 })
    expect(huge.status).toBe('failed')
    const fractional = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 1.5 })
    expect(fractional.length).toBeGreaterThan(0)
    const emptyKey = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_key: '  ' })
    expect(emptyKey.some((item) => item.field === 'output_key')).toBe(true)
    const missing = await host.runNode('feishu.bitable_read', { app_token: 'app_1' })
    expect(missing.status).toBe('failed')
    const unknown = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', lark_app: 'legacy' })
    expect(unknown.status).toBe('failed')
    expect(unknown.error).toContain('not an allowed property')
    const emptyFields = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', field_names: ['a', 2 as any] })
    expect(emptyFields.some((item) => item.field === 'field_names')).toBe(true)
    await host.dispose()
  })

  it('reports missing credentials, API errors and HTTP failures with API name/code/msg/log_id and no secrets', async () => {
    delete process.env.EPS_FEISHU_APP_ID
    installFetchStub(() => ({ status: 500, body: { code: 500, msg: 'should not be called' } }))
    const host = await makeHost()
    const missingCreds = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1' })
    expect(missingCreds.status).toBe('failed')
    expect(missingCreds.error).toContain('缺少飞书应用凭据')

    setFeishuEnv()
    let mode: 'api' | 'http' = 'api'
    installFetchStub(() => {
      if (mode === 'api') return { status: 200, body: { code: 1254005, msg: 'table not found', log_id: 'log-bit' } }
      return { status: 502, body: { code: 502, msg: 'bad gateway', log_id: 'log-http' }, headers: { 'retry-after': '0' } }
    })
    const config = { app_token: 'app_1', table_id: 'tbl_1' }
    const apiFailure = await host.runNode('feishu.bitable_read', config, { mode: 'real' })
    expect(apiFailure.status).toBe('failed')
    expect(apiFailure.error).toContain('读取多维表格')
    expect(apiFailure.error).toContain('1254005')
    expect(apiFailure.error).toContain('table not found')
    expect(apiFailure.error).toContain('log-bit')
    expect(apiFailure.error).not.toContain('test_secret_value')
    expect(apiFailure.error).not.toContain('t-tenant-1')

    mode = 'http'
    const httpFailure = await host.runNode('feishu.bitable_read', config, { mode: 'real' })
    expect(httpFailure.status).toBe('failed')
    expect(httpFailure.error).toContain('HTTP 502')
    expect(httpFailure.error).toContain('bad gateway')
    await host.dispose()
  })
})

describe('feishu.bitable_read reserved output_key', () => {
  it('rejects reserved output_key in both records and table formats', async () => {
    const host = await makeHost()
    for (const key of ['record_count', 'rows_affected']) {
      const recordsIssues = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_key: key })
      expect(recordsIssues.some((issue) => issue.field === 'output_key'), key).toBe(true)
      const tableIssues = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_format: 'table', output_key: key })
      expect(tableIssues.some((issue) => issue.field === 'output_key'), key).toBe(true)
    }
    for (const key of ['columns', 'rowcount']) {
      const tableIssues = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_format: 'table', output_key: key })
      expect(tableIssues.some((issue) => issue.field === 'output_key'), key).toBe(true)
      const recordsIssues = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_key: key })
      expect(recordsIssues, key).toEqual([])
    }
    const custom = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_key: 'items' })
    expect(custom).toEqual([])
    await host.dispose()
  })

  it('refuses reserved output_key at runtime before losing the record array', async () => {
    const stub = installFetchStub(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { items: [{ record_id: 'rec1', fields: { a: 1 } }], has_more: false } },
    }))
    const ctx = { signal: new AbortController().signal, logger: { info() {} } } as any
    await expect(bitableReadNode.execute({ config: { app_token: 'app_1', table_id: 'tbl_1', output_key: 'record_count' } } as any, ctx)).rejects.toThrow(/保留键/)
    await expect(
      bitableReadNode.execute({ config: { app_token: 'app_1', table_id: 'tbl_1', output_format: 'table', output_key: 'columns' } } as any, ctx),
    ).rejects.toThrow(/保留键/)
    expect(stub.apiCalls()).toHaveLength(0)
  })
})

describe('feishu.bitable_read official filter contract', () => {
  it('parses legacy filter_formula into official conditions and rejects ambiguous or unsupported formulas', () => {
    expect(parseFilterFormula('CurrentValue.[状态]="启用"')).toEqual({
      conjunction: 'and',
      conditions: [{ field_name: '状态', operator: 'is', value: ['启用'] }],
    })
    expect(parseFilterFormula('CurrentValue.[职位]="初级销售员" OR CurrentValue.[职位]="高级销售员"')).toEqual({
      conjunction: 'or',
      conditions: [
        { field_name: '职位', operator: 'is', value: ['初级销售员'] },
        { field_name: '职位', operator: 'is', value: ['高级销售员'] },
      ],
    })
    expect(parseFilterFormula('CurrentValue.[名称].contains("urgent") AND CurrentValue.[数量]>=10')).toEqual({
      conjunction: 'and',
      conditions: [
        { field_name: '名称', operator: 'contains', value: ['urgent'] },
        { field_name: '数量', operator: 'isGreaterEqual', value: ['10'] },
      ],
    })
    expect(parseFilterFormula('AND(CurrentValue.[a]=1, CurrentValue.[b]!="x")')).toEqual({
      conjunction: 'and',
      conditions: [
        { field_name: 'a', operator: 'is', value: ['1'] },
        { field_name: 'b', operator: 'isNot', value: ['x'] },
      ],
    })
    expect(parseFilterFormula('CurrentValue.[日期]=TODAY()')).toEqual({
      conjunction: 'and',
      conditions: [{ field_name: '日期', operator: 'is', value: ['Today'] }],
    })
    expect(() => parseFilterFormula('CurrentValue.[a]=1 OR CurrentValue.[b]=2 AND CurrentValue.[c]=3')).toThrow(/混用 AND\/OR/)
    expect(() => parseFilterFormula('CurrentValue.[a]=1 OR (CurrentValue.[b]=2 AND CurrentValue.[c]=3)')).toThrow(/混用 AND\/OR/)
    expect(() => parseFilterFormula('status = "启用"')).toThrow(/无法解析/)
    expect(() => parseFilterFormula('CurrentValue.[a]=UNKNOWN()')).toThrow(/无法解析/)
  })

  it('sends official structured filter_conditions with conjunction and normalized string values', async () => {
    const stub = installFetchStub(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { items: [{ record_id: 'rec1', fields: { 状态: '启用' } }], has_more: false } },
    }))
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_read', {
      app_token: 'app_1',
      table_id: 'tbl_1',
      filter_conjunction: 'or',
      filter_conditions: [
        { field_name: '状态', operator: 'is', value: ['启用'] },
        { field_name: '数量', operator: 'isGreaterEqual', value: [10] },
        { field_name: '完成', operator: 'is', value: [true] },
        { field_name: '备注', operator: 'isNotEmpty' },
      ],
    })
    expect(result.status).toBe('success')
    expect(stub.apiCalls()[0]!.body).toEqual({
      filter: {
        conjunction: 'or',
        conditions: [
          { field_name: '状态', operator: 'is', value: ['启用'] },
          { field_name: '数量', operator: 'isGreaterEqual', value: ['10'] },
          { field_name: '完成', operator: 'is', value: ['true'] },
          { field_name: '备注', operator: 'isNotEmpty', value: [] },
        ],
      },
    })
    await host.dispose()
  })

  it('sends filter_formula as official conditions in the records/search body', async () => {
    const stub = installFetchStub(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { items: [], has_more: false } },
    }))
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_read', {
      app_token: 'app_1',
      table_id: 'tbl_1',
      filter_formula: 'CurrentValue.[状态]="启用" OR CurrentValue.[数量]>10',
    })
    expect(result.status).toBe('success')
    expect(stub.apiCalls()[0]!.body).toEqual({
      filter: {
        conjunction: 'or',
        conditions: [
          { field_name: '状态', operator: 'is', value: ['启用'] },
          { field_name: '数量', operator: 'isGreater', value: ['10'] },
        ],
      },
    })
    await host.dispose()
  })

  it('validates structured filter shape, operators, formulas and mutual exclusion', async () => {
    const host = await makeHost()
    const base = { app_token: 'app_1', table_id: 'tbl_1' }
    const badOperator = await host.validateNode('feishu.bitable_read', {
      ...base,
      filter_conditions: [{ field_name: '状态', operator: 'like', value: ['x'] }],
    })
    expect(badOperator.some((issue) => issue.field === 'filter_conditions' && issue.message.includes('operator'))).toBe(true)
    const missingValue = await host.validateNode('feishu.bitable_read', {
      ...base,
      filter_conditions: [{ field_name: '状态', operator: 'is' }],
    })
    expect(missingValue.some((issue) => issue.field === 'filter_conditions' && issue.message.includes('value'))).toBe(true)
    const emptyWithValue = await host.validateNode('feishu.bitable_read', {
      ...base,
      filter_conditions: [{ field_name: '备注', operator: 'isEmpty', value: ['x'] }],
    })
    expect(emptyWithValue.some((issue) => issue.field === 'filter_conditions')).toBe(true)
    const badFormula = await host.validateNode('feishu.bitable_read', { ...base, filter_formula: 'status = "x"' })
    expect(badFormula.some((issue) => issue.field === 'filter_formula')).toBe(true)
    const conflict = await host.validateNode('feishu.bitable_read', {
      ...base,
      filter_formula: 'CurrentValue.[状态]="启用"',
      filter_conditions: [{ field_name: '状态', operator: 'is', value: ['启用'] }],
    })
    expect(conflict.some((issue) => issue.message.includes('不能同时使用'))).toBe(true)
    const badConjunction = await host.validateNode('feishu.bitable_read', { ...base, filter_conjunction: 'xor' as any })
    expect(badConjunction.some((issue) => issue.field === 'filter_conjunction')).toBe(true)
    const good = await host.validateNode('feishu.bitable_read', {
      ...base,
      filter_conditions: [{ field_name: '状态', operator: 'is', value: ['启用'] }],
      filter_conjunction: 'and',
    })
    expect(good).toEqual([])
    await host.dispose()
  })

  it('stops pagination on an empty page even if has_more is true with a new token', async () => {
    let page = 0
    const stub = installFetchStub(() => {
      page += 1
      if (page === 1) {
        return { status: 200, body: { code: 0, msg: 'ok', data: { items: [{ record_id: 'rec1', fields: { a: 1 } }], has_more: true, page_token: 'p2' } } }
      }
      return { status: 200, body: { code: 0, msg: 'ok', data: { items: [], has_more: true, page_token: 'p3' } } }
    })
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 100 })
    expect(result.status).toBe('success')
    expect((result.output as Record<string, any>).record_count).toBe(1)
    expect(stub.apiCalls()).toHaveLength(2)
    await host.dispose()
  })
})
