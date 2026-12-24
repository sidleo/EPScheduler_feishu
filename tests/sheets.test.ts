import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearTokenCache } from '../src/client.js'
import {
  DEFAULT_SHEETS,
  NORMALIZED_SHEETS,
  clearFeishuEnv,
  installFetchStub,
  makeHost,
  setFeishuEnv,
  sheetMetainfoResponse,
  toolOutput,
  type StubCall,
  type StubResponse,
} from './helpers.js'

const TOKEN = 'shtcn_test_1'

function toolInput(call: StubCall): any {
  return JSON.parse(call.body.input)
}

interface RouterHandlers {
  metainfo?: (call: StubCall) => StubResponse
  read?: (call: StubCall) => StubResponse
  write?: (call: StubCall) => StubResponse
}

function sheetRouter(handlers: RouterHandlers) {
  return (call: StubCall): StubResponse => {
    if (call.path === `/open-apis/sheets/v2/spreadsheets/${TOKEN}/metainfo`) {
      return handlers.metainfo ? handlers.metainfo(call) : sheetMetainfoResponse(DEFAULT_SHEETS)
    }
    if (call.path === `/open-apis/sheet_ai/v2/spreadsheets/${TOKEN}/tools/invoke_read`) {
      return handlers.read ? handlers.read(call) : toolOutput({ ranges: [{ cells: [] }] })
    }
    if (call.path === `/open-apis/sheet_ai/v2/spreadsheets/${TOKEN}/tools/invoke_write`) {
      return handlers.write ? handlers.write(call) : toolOutput({})
    }
    return { status: 404, body: { code: 404, msg: `unexpected path ${call.path}` } }
  }
}

beforeEach(() => {
  setFeishuEnv()
})

afterEach(() => {
  clearFeishuEnv()
  clearTokenCache()
})

describe('feishu.sheets metainfo', () => {
  it('reads metainfo via GET and returns sheets plus resolved sheet details (test channel performs the read)', async () => {
    const stub = installFetchStub(sheetRouter({}))
    const host = await makeHost()
    const result = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, op: 'metainfo', sheet_name: 'Sheet1' })
    expect(result.status).toBe('success')
    expect(result.output).toEqual({
      sheets: NORMALIZED_SHEETS,
      sheet_id: 's1',
      row_count: 100,
      column_count: 5,
    })
    const call = stub.apiCalls()[0]!
    expect(call.method).toBe('GET')
    expect(call.path).toBe(`/open-apis/sheets/v2/spreadsheets/${TOKEN}/metainfo`)
    expect(call.headers.authorization).toBe('Bearer t-tenant-1')

    // Without sheet_name the old contract selects the first worksheet.
    const all = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, op: 'metainfo' })
    expect(all.status).toBe('success')
    expect(all.output).toEqual({ sheets: NORMALIZED_SHEETS, sheet_id: 's1', row_count: 100, column_count: 5 })
    const missing = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, op: 'metainfo', sheet_name: 'Nope' })
    expect(missing.status).toBe('failed')
    expect(missing.error).toContain('未找到工作表')
    await host.dispose()
  })

  it('requires sheet_name for non-metainfo ops and validates ranges/min-max', async () => {
    const host = await makeHost()
    const missingSheet = await host.validateNode('feishu.sheets', { spreadsheet_token: TOKEN, op: 'read' })
    expect(missingSheet[0]?.message).toContain('sheet_name')
    expect(await host.validateNode('feishu.sheets', { spreadsheet_token: TOKEN, op: 'metainfo' })).toEqual([])
    const badMaxMin = await host.validateNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', min_rows: 5, max_rows: 2 })
    expect(badMaxMin.some((item) => item.message.includes('min_rows'))).toBe(true)
    const badCol = await host.validateNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', last_col: '1A' })
    expect(badCol.some((item) => item.field === 'last_col')).toBe(true)
    const badRange = await host.validateNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', range: 'A0:B2' })
    expect(badRange.some((item) => item.field === 'range')).toBe(true)
    const badValues = await host.validateNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', values: 5 })
    expect(badValues.some((item) => item.field === 'values')).toBe(true)
    const ok = await host.validateNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      op: 'replace',
      range: 'A1:B2',
      last_col: 'B',
      values: [['a']],
      columns: ['a'],
      skip_if_same: true,
      sync_filter_range: false,
      min_rows: 0,
      max_rows: 10,
    })
    expect(ok).toEqual([])
    await host.dispose()
  })
})

describe('feishu.sheets read', () => {
  it('auto-ranges from metainfo dimensions, converts booleans/nulls and trims trailing empty rows', async () => {
    const stub = installFetchStub(
      sheetRouter({
        read: () =>
          toolOutput({
            ranges: [
              {
                cells: [
                  ['a', true, null, 3],
                  ['b', false, 'x', null],
                  [null, null, '', null],
                ],
              },
            ],
          }),
      }),
    )
    const host = await makeHost()
    const result = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'read' })
    expect(result.status).toBe('success')
    expect(result.output).toEqual({
      rows: [
        ['a', '1', '', 3],
        ['b', '0', 'x', ''],
      ],
      rowcount: 2,
      sheet_id: 's1',
    })
    const calls = stub.apiCalls()
    expect(calls.map((call) => call.path)).toEqual([
      `/open-apis/sheets/v2/spreadsheets/${TOKEN}/metainfo`,
      `/open-apis/sheet_ai/v2/spreadsheets/${TOKEN}/tools/invoke_read`,
    ])
    const readCall = calls[1]!
    expect(readCall.method).toBe('POST')
    expect(readCall.body.tool_name).toBe('get_cell_ranges')
    expect(toolInput(readCall)).toEqual({
      excel_id: TOKEN,
      sheet_name: 'Sheet1',
      ranges: ['A1:E100'],
      cell_limit: 1_000_000_000,
      max_chars: 50_000_000,
    })
    await host.dispose()
  })

  it('returns standardized table rows and columns when output_format=table', async () => {
    installFetchStub(sheetRouter({
      read: () => toolOutput({ ranges: [{ cells: [['名称', '数量', '日期'], ['苹果', '12', '2026-12-23'], ['梨', null, '2026-12-24']] }] }),
    }))
    const host = await makeHost()
    const result = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'read', output_format: 'table' })
    expect(result.status).toBe('success')
    expect(result.output).toEqual({
      rows: [{ 名称: '苹果', 数量: '12', 日期: '2026-12-23' }, { 名称: '梨', 数量: '', 日期: '2026-12-24' }],
      columns: ['名称', '数量', '日期'],
      rowcount: 2,
      sheet_id: 's1',
    })
    await host.dispose()
  })

  it('supports explicit range and start_row/last_col/end_row auto range', async () => {
    const inputs: any[] = []
    installFetchStub(
      sheetRouter({
        read: (call) => {
          inputs.push(toolInput(call))
          return toolOutput({ ranges: [{ cells: [] }] })
        },
      }),
    )
    const host = await makeHost()
    const explicit = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', range: 'B2:D4' })
    expect(explicit.status).toBe('success')
    expect(explicit.output).toEqual({ rows: [], rowcount: 0, sheet_id: 's1' })
    const auto = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      start_row: 2,
      last_col: 'C',
      end_row: 5,
    })
    expect(auto.status).toBe('success')
    const limits = { cell_limit: 1_000_000_000, max_chars: 50_000_000 }
    expect(inputs).toEqual([
      { excel_id: TOKEN, sheet_name: 'Sheet1', ranges: ['B2:D4'], ...limits },
      { excel_id: TOKEN, sheet_name: 'Sheet1', ranges: ['A2:C5'], ...limits },
    ])
    await host.dispose()
  })

  it('needs credentials in the test channel for read (real read-only call)', async () => {
    delete process.env.EPS_FEISHU_APP_ID
    delete process.env.EPS_FEISHU_APP_SECRET
    installFetchStub(sheetRouter({}))
    const host = await makeHost()
    const result = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'read' })
    expect(result.status).toBe('failed')
    expect(result.dryRun?.ok).toBe(false)
    expect(result.error).toContain('缺少飞书应用凭据')
    await host.dispose()
  })
})

describe('feishu.sheets replace (real)', () => {
  it('writes a 2D array as strings with set_cell_range and reports changed/rows_written', async () => {
    const writes: StubCall[] = []
    const reads: any[] = []
    const stub = installFetchStub(
      sheetRouter({
        read: (call) => {
          reads.push(toolInput(call))
          return toolOutput({ ranges: [{ cells: [['', ''], ['', '']] }] })
        },
        write: (call) => {
          writes.push(call)
          return toolOutput({})
        },
      }),
    )
    const host = await makeHost()
    const result = await host.runNode(
      'feishu.sheets',
      {
        spreadsheet_token: TOKEN,
        sheet_name: 'Sheet1',
        op: 'replace',
        start_row: 2,
        values: [
          ['a', 1],
          [true, null],
        ],
      },
      { mode: 'real' },
    )
    expect(result.status).toBe('success')
    expect(result.output).toEqual({ changed: true, rows_written: 2, rowcount: 2, range: 'A2:B3', sheet_id: 's1' })
    expect(reads).toEqual([
      { excel_id: TOKEN, sheet_name: 'Sheet1', ranges: ['A2:B3'], cell_limit: 1_000_000_000, max_chars: 50_000_000 },
    ])
    expect(writes).toHaveLength(1)
    const write = writes[0]!
    expect(write.method).toBe('POST')
    expect(write.path).toBe(`/open-apis/sheet_ai/v2/spreadsheets/${TOKEN}/tools/invoke_write`)
    expect(write.body.tool_name).toBe('set_cell_range')
    expect(toolInput(write)).toEqual({
      excel_id: TOKEN,
      sheet_name: 'Sheet1',
      range: 'A2:B3',
      cells: [
        [{ value: 'a' }, { value: '1' }],
        [{ value: 'true' }, {}],
      ],
    })
    expect(stub.apiCalls().map((call) => call.path.split('/').pop())).toEqual(['metainfo', 'invoke_read', 'invoke_write'])
    await host.dispose()
  })

  it('converts object arrays with columns, accepts JSON string values and skips old reads when skip_if_same=false', async () => {
    const writes: StubCall[] = []
    installFetchStub(
      sheetRouter({
        write: (call) => {
          writes.push(call)
          return toolOutput({})
        },
      }),
    )
    const host = await makeHost()
    const objects = await host.runNode(
      'feishu.sheets',
      {
        spreadsheet_token: TOKEN,
        sheet_name: 'Sheet1',
        op: 'replace',
        skip_if_same: false,
        values: [
          { name: 'a', age: 1 },
          { name: 'b' },
        ],
        columns: ['name', 'age', 'extra'],
      },
      { mode: 'real' },
    )
    expect(objects.status).toBe('success')
    expect(objects.output).toEqual({ changed: true, rows_written: 2, rowcount: 2, range: 'A1:C2', sheet_id: 's1' })
    expect(toolInput(writes[0]!)).toEqual({
      excel_id: TOKEN,
      sheet_name: 'Sheet1',
      range: 'A1:C2',
      cells: [
        [{ value: 'a' }, { value: '1' }, {}],
        [{ value: 'b' }, {}, {}],
      ],
    })
    expect(writes).toHaveLength(1)

    const jsonString = await host.runNode(
      'feishu.sheets',
      {
        spreadsheet_token: TOKEN,
        sheet_name: 'Sheet1',
        op: 'replace',
        skip_if_same: false,
        values: JSON.stringify([['x'], ['y']]),
      },
      { mode: 'real' },
    )
    expect(jsonString.status).toBe('success')
    expect(jsonString.output).toMatchObject({ range: 'A1:A2', rowcount: 2, rows_written: 2 })
    expect(toolInput(writes[1]!)).toMatchObject({ range: 'A1:A2', cells: [[{ value: 'x' }], [{ value: 'y' }]] })
    await host.dispose()
  })

  it('skip_if_same compares the old region as strings ignoring trailing empty rows', async () => {
    const writes: StubCall[] = []
    const stub = installFetchStub(
      sheetRouter({
        read: () => toolOutput({ ranges: [{ cells: [['a', 1], ['b', null], ['', '']] }] }),
        write: (call) => {
          writes.push(call)
          return toolOutput({})
        },
      }),
    )
    const host = await makeHost()
    const same = await host.runNode(
      'feishu.sheets',
      {
        spreadsheet_token: TOKEN,
        sheet_name: 'Sheet1',
        op: 'replace',
        values: [
          ['a', '1'],
          ['b', ''],
        ],
      },
      { mode: 'real' },
    )
    expect(same.status).toBe('success')
    expect(same.output).toEqual({ changed: false, rows_written: 0, rowcount: 2, range: 'A1:B2', sheet_id: 's1' })
    expect(writes).toHaveLength(0)
    expect(stub.apiCalls().map((call) => call.path.split('/').pop())).toEqual(['metainfo', 'invoke_read'])

    // skip_if_same=false avoids the old-region read entirely and writes unconditionally.
    const forced = await host.runNode(
      'feishu.sheets',
      {
        spreadsheet_token: TOKEN,
        sheet_name: 'Sheet1',
        op: 'replace',
        skip_if_same: false,
        values: [['a', '1']],
      },
      { mode: 'real' },
    )
    expect(forced.status).toBe('success')
    expect(forced.output).toMatchObject({ changed: true, rows_written: 1 })
    expect(writes).toHaveLength(1)
    await host.dispose()
  })

  it('last_col pads rows, clears extra old rows before writing', async () => {
    const writes: StubCall[] = []
    const reads: any[] = []
    installFetchStub(
      sheetRouter({
        read: (call) => {
          reads.push(toolInput(call))
          return toolOutput({ ranges: [{ cells: [['old1', 'old2'], ['r2c1', 'r2c2'], ['r3c1', null]] }] })
        },
        write: (call) => {
          writes.push(call)
          return toolOutput({})
        },
      }),
    )
    const host = await makeHost()
    const result = await host.runNode(
      'feishu.sheets',
      {
        spreadsheet_token: TOKEN,
        sheet_name: 'Sheet1',
        op: 'replace',
        start_row: 1,
        last_col: 'B',
        end_row: 5,
        skip_if_same: false,
        values: [['x', 'y']],
      },
      { mode: 'real' },
    )
    expect(result.status).toBe('success')
    expect(result.output).toEqual({ changed: true, rows_written: 1, rowcount: 1, range: 'A1:B1', sheet_id: 's1' })
    // last_col mode scans to the sheet row_count (100) regardless of end_row (5).
    expect(reads).toEqual([
      { excel_id: TOKEN, sheet_name: 'Sheet1', ranges: ['A1:B100'], cell_limit: 1_000_000_000, max_chars: 50_000_000 },
    ])
    expect(writes.map((call) => call.body.tool_name)).toEqual(['clear_cell_range', 'set_cell_range'])
    expect(toolInput(writes[0]!)).toEqual({ clear_type: 'contents', excel_id: TOKEN, sheet_name: 'Sheet1', range: 'A2:B3' })
    expect(toolInput(writes[1]!)).toEqual({
      excel_id: TOKEN,
      sheet_name: 'Sheet1',
      range: 'A1:B1',
      cells: [[{ value: 'x' }, { value: 'y' }]],
    })
    await host.dispose()
  })

  it('sync_filter_range updates the existing filter range and preserves its rules', async () => {
    const calls: StubCall[] = []
    installFetchStub(
      sheetRouter({
        read: (call) => {
          calls.push(call)
          // Old gateway shape: data.output = {"sheets":[{"sheet_id":...,"filters":[{"filter_id":...,"details":{"rules":[...]}}] }]}
          return toolOutput({
            sheets: [
              {
                sheet_id: 's1',
                filters: [
                  { filter_id: 'other', details: { rules: [{ field: 'other' }] } },
                  { filter_id: 's1', details: { rules: [{ field: 'a' }] } },
                ],
              },
            ],
          })
        },
        write: (call) => {
          calls.push(call)
          return toolOutput({})
        },
      }),
    )
    const host = await makeHost()
    const result = await host.runNode(
      'feishu.sheets',
      {
        spreadsheet_token: TOKEN,
        sheet_name: 'Sheet1',
        op: 'replace',
        skip_if_same: false,
        sync_filter_range: true,
        values: [
          ['a', 'b'],
          ['c', 'd'],
        ],
      },
      { mode: 'real' },
    )
    expect(result.status).toBe('success')
    expect(result.output).toMatchObject({ changed: true, rows_written: 2, range: 'A1:B2' })
    expect(calls).toHaveLength(3)
    expect(calls[0]!.body.tool_name).toBe('set_cell_range')
    expect(calls[1]!.path.endsWith('/tools/invoke_read')).toBe(true)
    expect(calls[1]!.body.tool_name).toBe('get_filter_objects')
    expect(toolInput(calls[1]!)).toEqual({ excel_id: TOKEN, sheet_id: 's1' })
    expect(calls[2]!.path.endsWith('/tools/invoke_write')).toBe(true)
    expect(calls[2]!.body.tool_name).toBe('manage_filter_object')
    expect(toolInput(calls[2]!)).toEqual({
      operation: 'update',
      excel_id: TOKEN,
      sheet_id: 's1',
      filter_id: 's1',
      properties: { range: 'A1:B2', rules: [{ field: 'a' }] },
    })
    await host.dispose()
  })

  it('enforces min_rows/max_rows limits', async () => {
    installFetchStub(sheetRouter({}))
    const host = await makeHost()
    const tooFew = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      op: 'replace',
      skip_if_same: false,
      values: [['a']],
      min_rows: 2,
    })
    expect(tooFew.status).toBe('failed')
    expect(tooFew.error).toContain('min_rows')
    const tooMany = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      op: 'replace',
      skip_if_same: false,
      values: [['a'], ['b']],
      max_rows: 1,
    })
    expect(tooMany.status).toBe('failed')
    expect(tooMany.error).toContain('max_rows')
    const edge = await host.runNode(
      'feishu.sheets',
      {
        spreadsheet_token: TOKEN,
        sheet_name: 'Sheet1',
        op: 'replace',
        skip_if_same: false,
        values: [['a'], ['b']],
        min_rows: 2,
        max_rows: 2,
      },
      { mode: 'real' },
    )
    expect(edge.status).toBe('success')
    expect(edge.output).toMatchObject({ rows_written: 2 })
    await host.dispose()
  })

  it('rejects object arrays without columns and malformed values', async () => {
    installFetchStub(sheetRouter({}))
    const host = await makeHost()
    const noColumns = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      op: 'replace',
      values: [{ a: 1 }],
    })
    expect(noColumns.status).toBe('failed')
    expect(noColumns.error).toContain('columns')
    const notJson = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      op: 'replace',
      values: '{bad json',
    })
    expect(notJson.status).toBe('failed')
    expect(notJson.error).toContain('JSON')
    const overflow = await host.runNode(
      'feishu.sheets',
      { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'replace', range: 'A1:A2', skip_if_same: false, values: [['x'], ['y'], ['z']] },
      { mode: 'real' },
    )
    expect(overflow.status).toBe('failed')
    expect(overflow.error).toContain('超过 range')
    await host.dispose()
  })
})

describe('feishu.sheets clear', () => {
  it('clears an auto range through last_col/start_row/end_row and an explicit range', async () => {
    const writes: StubCall[] = []
    installFetchStub(
      sheetRouter({
        write: (call) => {
          writes.push(call)
          return toolOutput({})
        },
      }),
    )
    const host = await makeHost()
    const auto = await host.runNode(
      'feishu.sheets',
      { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'clear', last_col: 'C', start_row: 2 },
      { mode: 'real' },
    )
    expect(auto.status).toBe('success')
    expect(auto.output).toEqual({ cleared_range: 'A2:C100', sheet_id: 's1' })
    expect(writes[0]!.body.tool_name).toBe('clear_cell_range')
    expect(toolInput(writes[0]!)).toEqual({ clear_type: 'contents', excel_id: TOKEN, sheet_name: 'Sheet1', range: 'A2:C100' })

    const explicit = await host.runNode(
      'feishu.sheets',
      { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'clear', range: 'B2:D4' },
      { mode: 'real' },
    )
    expect(explicit.status).toBe('success')
    expect(explicit.output).toEqual({ cleared_range: 'B2:D4', sheet_id: 's1' })
    expect(toolInput(writes[1]!)).toMatchObject({ range: 'B2:D4', clear_type: 'contents' })

    const withEndRow = await host.runNode(
      'feishu.sheets',
      { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'clear', last_col: 'B', start_row: 3, end_row: 7 },
      { mode: 'real' },
    )
    expect(withEndRow.output).toEqual({ cleared_range: 'A3:B7', sheet_id: 's1' })
    await host.dispose()
  })

  it('requires last_col when clear has no explicit range', async () => {
    installFetchStub(sheetRouter({}))
    const host = await makeHost()
    const result = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'clear' })
    expect(result.status).toBe('failed')
    expect(result.dryRun?.ok).toBe(false)
    expect(result.error).toContain('last_col')
    await host.dispose()
  })
})

describe('feishu.sheets test channel previews', () => {
  it('replace/clear previews locally without network or credentials and include legacy fields', async () => {
    delete process.env.EPS_FEISHU_APP_ID
    delete process.env.EPS_FEISHU_APP_SECRET
    let requested = false
    installFetchStub(() => {
      requested = true
      return { status: 500, body: { code: 500, msg: 'should not be called' } }
    })
    const host = await makeHost()
    const replace = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      op: 'replace',
      skip_if_same: true,
      sync_filter_range: true,
      values: [['a', 1]],
    })
    expect(replace.status).toBe('success')
    expect(replace.output).toMatchObject({
      skipped: true,
      changed: false,
      rows_written: 0,
      rowcount: 1,
      range: 'A1:B1',
      sheet_id: '',
    })
    expect((replace.output as Record<string, any>).preview).toMatchObject({
      op: 'replace',
      sheet_name: 'Sheet1',
      range: 'A1:B1',
      rows: [['a', '1']],
      rowcount: 1,
      skip_if_same: true,
      sync_filter_range: true,
    })

    const clear = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      op: 'clear',
      last_col: 'B',
      start_row: 2,
      end_row: 4,
    })
    expect(clear.status).toBe('success')
    expect(clear.output).toMatchObject({ skipped: true, cleared_range: 'A2:B4', sheet_id: '' })
    expect((clear.output as Record<string, any>).preview).toMatchObject({ op: 'clear', range: 'A2:B4', last_col: 'B', start_row: 2, end_row: 4 })

    const clearAutoEnd = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      op: 'clear',
      last_col: 'B',
      start_row: 2,
    })
    expect(clearAutoEnd.output).toMatchObject({ skipped: true, cleared_range: 'A2:B2' })
    expect(requested).toBe(false)
    await host.dispose()
  })
})

describe('feishu.sheets error mapping', () => {
  it('maps API code/msg/log_id, HTTP failures and malformed tool output without leaking credentials', async () => {
    let mode: 'api' | 'http' | 'malformed' = 'api'
    installFetchStub(
      sheetRouter({
        read: () => {
          if (mode === 'api') return { status: 200, body: { code: 90202, msg: 'range bad', log_id: 'log-sheet' } }
          if (mode === 'http') return { status: 500, body: { code: 500, msg: 'engine down', log_id: 'log-500' }, headers: { 'retry-after': '0' } }
          return toolOutput({ ranges: [] })
        },
      }),
    )
    const host = await makeHost()
    const config = { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'read' }
    const apiFailure = await host.runNode('feishu.sheets', config, { mode: 'real' })
    expect(apiFailure.status).toBe('failed')
    expect(apiFailure.error).toContain('读取单元格')
    expect(apiFailure.error).toContain('90202')
    expect(apiFailure.error).toContain('range bad')
    expect(apiFailure.error).toContain('log-sheet')
    expect(apiFailure.error).not.toContain('test_secret_value')
    expect(apiFailure.error).not.toContain('t-tenant-1')

    mode = 'http'
    const httpFailure = await host.runNode('feishu.sheets', config, { mode: 'real' })
    expect(httpFailure.status).toBe('failed')
    expect(httpFailure.error).toContain('HTTP 500')
    expect(httpFailure.error).toContain('engine down')

    mode = 'malformed'
    const malformed = await host.runNode('feishu.sheets', config, { mode: 'real' })
    expect(malformed.status).toBe('failed')
    expect(malformed.error).toContain('ranges[0].cells')
    await host.dispose()
  })
})

describe('feishu.sheets table output and filter sync fixes', () => {
  it('trims trailing empty header cells in table mode and ignores data columns past the header', async () => {
    installFetchStub(
      sheetRouter({
        read: () =>
          toolOutput({
            ranges: [
              {
                cells: [
                  ['名称', '数量', '', ''],
                  ['苹果', 12, '', ''],
                  ['梨', null, '', ''],
                ],
              },
            ],
          }),
      }),
    )
    const host = await makeHost()
    const result = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'read', output_format: 'table' })
    expect(result.status).toBe('success')
    expect(result.output).toEqual({
      rows: [
        { 名称: '苹果', 数量: '12' },
        { 名称: '梨', 数量: '' },
      ],
      columns: ['名称', '数量'],
      rowcount: 2,
      sheet_id: 's1',
    })
    await host.dispose()
  })

  it('rejects middle blank or duplicate headers, and returns empty table output for empty or header-only sheets', async () => {
    let cells: unknown[][] = [['名称', '', '数量'], ['A', 'x', '1']]
    installFetchStub(sheetRouter({ read: () => toolOutput({ ranges: [{ cells }] }) }))
    const host = await makeHost()
    const middleBlank = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'read', output_format: 'table' })
    expect(middleBlank.status).toBe('failed')
    expect(middleBlank.error).toContain('每个列名都不能为空')
    cells = [['名称', '名称'], ['A', 'B']]
    const duplicate = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'read', output_format: 'table' })
    expect(duplicate.status).toBe('failed')
    expect(duplicate.error).toContain('不能重复')
    cells = []
    const empty = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'read', output_format: 'table' })
    expect(empty.status).toBe('success')
    expect(empty.output).toEqual({ rows: [], columns: [], rowcount: 0, sheet_id: 's1' })
    cells = [['名称', '数量', '']]
    const headerOnly = await host.runNode('feishu.sheets', { spreadsheet_token: TOKEN, sheet_name: 'Sheet1', op: 'read', output_format: 'table' })
    expect(headerOnly.status).toBe('success')
    expect(headerOnly.output).toEqual({ rows: [], columns: ['名称', '数量'], rowcount: 0, sheet_id: 's1' })
    await host.dispose()
  })

  it('sync_filter_range skips when the target sheet has no filter instead of updating another sheet filter', async () => {
    const calls: StubCall[] = []
    installFetchStub(
      sheetRouter({
        read: (call) => {
          calls.push(call)
          return toolOutput({
            sheets: [
              { sheet_id: 's1', filters: [{ filter_id: 's1', details: { rules: [{ field: 'a' }] } }] },
            ],
          })
        },
        write: (call) => {
          calls.push(call)
          return toolOutput({})
        },
      }),
    )
    const host = await makeHost()
    const result = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Other',
      op: 'replace',
      skip_if_same: false,
      sync_filter_range: true,
      values: [['a', 'b']],
    }, { mode: 'real' })
    expect(result.status).toBe('success')
    expect(result.output).toMatchObject({ changed: true, range: 'A1:B1', sheet_id: 's2' })
    expect(calls.some((call) => call.body?.tool_name === 'manage_filter_object')).toBe(false)
    expect(calls.filter((call) => call.body?.tool_name === 'get_filter_objects')).toHaveLength(1)
    await host.dispose()
  })

  it('sync_filter_range picks the filter owned by the current sheet across multiple sheets', async () => {
    const calls: StubCall[] = []
    installFetchStub(
      sheetRouter({
        read: (call) => {
          calls.push(call)
          return toolOutput({
            sheets: [
              { sheet_id: 's2', filters: [{ filter_id: 's2', details: { rules: [{ field: 'other' }] } }] },
              { sheet_id: 's1', filters: [{ filter_id: 's1', details: { rules: [{ field: 'a' }] } }] },
            ],
          })
        },
        write: (call) => {
          calls.push(call)
          return toolOutput({})
        },
      }),
    )
    const host = await makeHost()
    const result = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      op: 'replace',
      skip_if_same: false,
      sync_filter_range: true,
      values: [['a', 'b']],
    }, { mode: 'real' })
    expect(result.status).toBe('success')
    const manage = calls.find((call) => call.body?.tool_name === 'manage_filter_object')
    expect(toolInput(manage!)).toEqual({
      operation: 'update',
      excel_id: TOKEN,
      sheet_id: 's1',
      filter_id: 's1',
      properties: { range: 'A1:B1', rules: [{ field: 'a' }] },
    })
    await host.dispose()
  })

  it('sync_filter_range skips updating when rules are missing to avoid wiping filter rules', async () => {
    const calls: StubCall[] = []
    installFetchStub(
      sheetRouter({
        read: (call) => {
          calls.push(call)
          return toolOutput({ sheets: [{ sheet_id: 's1', filters: [{ filter_id: 's1', details: {} }] }] })
        },
        write: (call) => {
          calls.push(call)
          return toolOutput({})
        },
      }),
    )
    const host = await makeHost()
    const result = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      op: 'replace',
      skip_if_same: false,
      sync_filter_range: true,
      values: [['a', 'b']],
    }, { mode: 'real' })
    expect(result.status).toBe('success')
    expect(calls.some((call) => call.body?.tool_name === 'manage_filter_object')).toBe(false)
    await host.dispose()
  })

  it('still syncs the filter range when skip_if_same skips the write', async () => {
    const calls: StubCall[] = []
    let readCall = 0
    installFetchStub(
      sheetRouter({
        read: (call) => {
          calls.push(call)
          readCall += 1
          if (readCall === 1) return toolOutput({ ranges: [{ cells: [['A', '1']] }] })
          return toolOutput({
            sheets: [{ sheet_id: 's1', filters: [{ filter_id: 's1', details: { rules: [{ field: 'a' }], range: 'A1:B5' } }] }],
          })
        },
        write: (call) => {
          calls.push(call)
          return toolOutput({})
        },
      }),
    )
    const host = await makeHost()
    const result = await host.runNode('feishu.sheets', {
      spreadsheet_token: TOKEN,
      sheet_name: 'Sheet1',
      op: 'replace',
      skip_if_same: true,
      sync_filter_range: true,
      values: [['A', '1']],
    }, { mode: 'real' })
    expect(result.status).toBe('success')
    expect(result.output).toMatchObject({ changed: false, rows_written: 0, range: 'A1:B1', sheet_id: 's1' })
    const tools = calls.map((call) => call.body?.tool_name).filter(Boolean)
    expect(tools).toEqual(['get_cell_ranges', 'get_filter_objects', 'manage_filter_object'])
    const manage = calls.find((call) => call.body?.tool_name === 'manage_filter_object')
    expect(toolInput(manage!)).toEqual({
      operation: 'update',
      excel_id: TOKEN,
      sheet_id: 's1',
      filter_id: 's1',
      properties: { range: 'A1:B1', rules: [{ field: 'a' }] },
    })
    await host.dispose()
  })
})
