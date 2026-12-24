import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import type { NodeDefinition } from '@epscheduler/sdk'
import plugin, {
  bitableReadNode,
  bitableWriteNode,
  bitableOutputsFromConfig,
  definitions,
  inject,
  messageNode,
  name,
  PLUGIN_META,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  sheetsNode,
  sheetsOutputsFromConfig,
} from '../src/index.js'
import { MANIFEST, makeHost } from './helpers.js'

const EXPECTED_CODES = ['feishu.message', 'feishu.sheets', 'feishu.bitable_read', 'feishu.bitable_write']

const EXPECTED_CATALOG = [
  { code: 'feishu.message', displayName: '发送飞书消息' },
  { code: 'feishu.sheets', displayName: '飞书电子表格' },
  { code: 'feishu.bitable_read', displayName: '读取飞书多维表格' },
  { code: 'feishu.bitable_write', displayName: '写入飞书多维表格' },
]

describe('feishu node pack', () => {
  it('declares the expected package identity, manifest and static catalog', () => {
    expect(name).toBe('feishu')
    expect(inject).toEqual(['nodes'])
    expect(PLUGIN_NAME).toBe('@epscheduler/plugin-feishu')
    expect(PLUGIN_VERSION).toBe('1.2.2')
    expect(MANIFEST.name).toBe(PLUGIN_NAME)
    expect(MANIFEST.version).toBe(PLUGIN_VERSION)
    expect(MANIFEST.license).toBe('MIT')
    expect(MANIFEST.type).toBe('module')
    expect(MANIFEST.engines.epscheduler).toBe('>=1.0.0 <2')
    expect(MANIFEST.dependencies).toBeUndefined()
    expect(MANIFEST.epscheduler).toMatchObject({
      apiVersion: 1,
      displayName: '飞书节点',
      description: '发送飞书消息、读写飞书电子表格与读写飞书多维表格的通用节点',
      permissions: ['network', 'host-environment'],
    })
    expect(MANIFEST.epscheduler.nodes).toEqual(EXPECTED_CATALOG)
    expect(definitions.map((definition) => definition.code)).toEqual(EXPECTED_CODES)
    expect(definitions.map((definition) => ({ code: definition.code, displayName: definition.displayName }))).toEqual(EXPECTED_CATALOG)
  })

  it('uses the feishu category, version, plugin metadata and strict object schemas without lark_app', () => {
    for (const definition of definitions) {
      expect(definition.category, definition.code).toBe('feishu')
      expect(definition.version, definition.code).toBe('1.2.2')
      expect(definition.plugin, definition.code).toEqual({ name: PLUGIN_NAME, version: PLUGIN_VERSION })
      expect(definition.plugin, definition.code).toEqual(PLUGIN_META)
      expect(definition.configSchema.type, definition.code).toBe('object')
      expect(definition.configSchema.additionalProperties, definition.code).toBe(false)
      const props = definition.configSchema.properties as Record<string, unknown>
      expect(props.lark_app, definition.code).toBeUndefined()
      expect(definition.docs, definition.code).toContain('feishu.')
      expect(definition.docs, definition.code).toContain('EPS_FEISHU_APP_ID')
    }
    expect(messageNode.sideEffects).toBe(true)
    expect(messageNode.outputs).toEqual(['message_id', 'msg_type', 'chat_id'])
    expect(messageNode.configSchema.required).toEqual(['chat_id'])
    expect(sheetsNode.sideEffects).toBe(true)
    expect(bitableReadNode.sideEffects).toBe(false)
    expect(bitableReadNode.configSchema.required).toEqual(['app_token', 'table_id'])
    expect(bitableWriteNode.sideEffects).toBe(true)
    expect(bitableWriteNode.outputs).toEqual(['written_count', 'deleted_count', 'rows_affected', 'table_id', 'app_token', 'write_mode'])
  })

  it('declares outputs per sheets op and dynamic bitable output_key', () => {
    expect(sheetsOutputsFromConfig({ op: 'read' })).toEqual(['rows', 'rowcount', 'sheet_id'])
    expect(sheetsOutputsFromConfig({})).toEqual(['rows', 'rowcount', 'sheet_id'])
    expect(sheetsOutputsFromConfig({ op: 'replace' })).toEqual(['changed', 'rows_written', 'rowcount', 'range', 'sheet_id'])
    expect(sheetsOutputsFromConfig({ op: 'clear' })).toEqual(['cleared_range', 'sheet_id'])
    expect(sheetsOutputsFromConfig({ op: 'metainfo' })).toEqual(['sheets', 'sheet_id', 'row_count', 'column_count'])
    expect(bitableOutputsFromConfig({})).toEqual(['records', 'record_count', 'records_count', 'rows_affected'])
    expect(bitableOutputsFromConfig({ output_key: 'rows' })).toEqual(['rows', 'record_count', 'rows_count', 'rows_affected'])
    expect(bitableOutputsFromConfig({ output_key: ' rows ' })).toEqual(['rows', 'record_count', 'rows_count', 'rows_affected'])
    expect(bitableOutputsFromConfig({ output_format: 'table' })).toEqual(['rows', 'columns', 'rowcount', 'record_count', 'rows_count', 'rows_affected'])
    expect(sheetsOutputsFromConfig({ op: 'read', output_format: 'table' })).toEqual(['rows', 'columns', 'rowcount', 'sheet_id'])
  })

  it('adds concise x-help tooltips for key fields while preserving full technical descriptions', () => {
    const byCode = new Map(definitions.map((definition) => [definition.code, definition]))
    const propsOf = (code: string) =>
      (byCode.get(code)!.configSchema.properties ?? {}) as Record<string, any>
    const expectedHelpFields: Record<string, string[]> = {
      'feishu.message': ['chat_id', 'text', 'card', 'test_mode'],
      'feishu.sheets': [
        'spreadsheet_token',
        'sheet_name',
        'op',
        'output_format',
        'start_row',
        'last_col',
        'end_row',
        'range',
        'values',
        'columns',
        'skip_if_same',
        'sync_filter_range',
        'min_rows',
        'max_rows',
      ],
      'feishu.bitable_read': ['app_token', 'table_id', 'field_names', 'filter_formula', 'filter_conditions', 'filter_conjunction', 'max_records', 'output_key', 'output_format'],
      'feishu.bitable_write': [
        'rows',
        'app_token',
        'table_id',
        'write_mode',
        'update_keys',
        'sort_field',
        'sort_desc',
        'expect_rows',
        'min_rows',
        'max_rows',
        'allow_empty',
        'preview_limit',
        'timezone',
      ],
    }
    for (const [code, fields] of Object.entries(expectedHelpFields)) {
      const props = propsOf(code)
      for (const field of fields) {
        const help = props[field]?.['x-help']
        expect(typeof help, `${code}.${field} x-help`).toBe('string')
        expect(help.trim(), `${code}.${field} x-help non-empty`).not.toBe('')
        expect([...help].length, `${code}.${field} x-help length`).toBeLessThanOrEqual(60)
        expect(help, `${code}.${field} x-help single line`).not.toContain('\n')
        expect(typeof props[field].description, `${code}.${field} description`).toBe('string')
        expect(props[field].description, `${code}.${field} description differs`).not.toBe(help)
      }
    }
    expect(propsOf('feishu.message').card.description).toContain('可解析为 JSON 对象')
    expect(propsOf('feishu.sheets').last_col.description).toContain('row_count')
    expect(propsOf('feishu.sheets').sync_filter_range.description).toContain('get_filter_objects')
    expect(propsOf('feishu.bitable_read').filter_formula.description).toContain('CurrentValue.[状态]')
    expect(propsOf('feishu.bitable_read').output_key.description).toContain('rows_affected')
    // Actionable hints include complete examples and where to find IDs/tokens.
    expect(propsOf('feishu.message').chat_id['x-help']).toContain('oc_')
    expect(propsOf('feishu.bitable_read').filter_formula['x-help']).toContain('CurrentValue.[状态]="进行中"')
    expect(propsOf('feishu.bitable_read').filter_conditions['x-help']).toContain('field_name')
    expect(propsOf('feishu.bitable_read').app_token['x-help']).toContain('/base/')
    expect(propsOf('feishu.bitable_read').table_id['x-help']).toContain('table=')
    expect(propsOf('feishu.sheets').spreadsheet_token['x-help']).toContain('shtcn')
    expect(propsOf('feishu.sheets').range['x-help']).toContain('A1:F10')
    expect(propsOf('feishu.sheets').values['x-help']).toContain('二维数组')
    const collect = (value: unknown, out: Array<{ help: string; description?: unknown }>): void => {
      if (Array.isArray(value)) {
        for (const item of value) collect(item, out)
        return
      }
      if (typeof value !== 'object' || value === null) return
      const record = value as Record<string, unknown>
      if ('x-help' in record) out.push({ help: record['x-help'] as string, description: record.description })
      for (const nested of Object.values(record)) collect(nested, out)
    }
    for (const definition of definitions) {
      const collected: Array<{ help: string; description?: unknown }> = []
      collect(definition.configSchema, collected)
      for (const item of collected) {
        expect(typeof item.help, definition.code).toBe('string')
        expect([...item.help].length, definition.code).toBeLessThanOrEqual(60)
        expect(item.help.trim(), definition.code).not.toBe('')
        expect(item.help, definition.code).not.toContain('\n')
        expect(typeof item.description, definition.code).toBe('string')
      }
    }
  })

  it('passes plugin-tooling contract checks, registers 3 nodes and disposes cleanly', async () => {
    const host = await makeHost()
    expect(host.contractIssues).toEqual([])
    expect([...host.definitions.keys()]).toEqual(EXPECTED_CODES)
    await host.dispose()
    expect(host.definitions.size).toBe(0)
    expect(host.contractIssues).toEqual([])
  })

  it('loads as a real Cordis plugin and unregisters nodes on fiber disposal', async () => {
    const registered = new Map<string, NodeDefinition<any, any>>()
    const nodes = {
      register(definition: NodeDefinition<any, any>): () => void {
        if (registered.has(definition.code)) throw new Error(`duplicate ${definition.code}`)
        registered.set(definition.code, definition)
        return () => {
          registered.delete(definition.code)
        }
      },
      unregister(code: string) {
        registered.delete(code)
      },
      has: (code: string) => registered.has(code),
      get: (code: string) => registered.get(code),
      getInfo: () => undefined,
      list: () => [...registered.values()],
      listInfo: () => [],
      onChange: () => () => {},
    }
    const root = new Context()
    const hostFiber = root.plugin({ name: 'test-host', apply(ctx: any) { ctx.provide('nodes', nodes) } })
    await hostFiber.settle()
    const fiber = root.plugin(plugin as any)
    await fiber.settle()
    expect([...registered.keys()]).toEqual(EXPECTED_CODES)
    await fiber.dispose()
    expect(registered.size).toBe(0)
    await hostFiber.dispose()
  })

  it('rejects legacy lark_app config fields through the strict schema', async () => {
    const host = await makeHost()
    for (const code of EXPECTED_CODES) {
      const config: Record<string, unknown> = { lark_app: 'legacy-app' }
      if (code === 'feishu.message') Object.assign(config, { chat_id: 'oc_1', text: 'hi' })
      if (code === 'feishu.sheets') Object.assign(config, { spreadsheet_token: 'shtcn1', sheet_name: 'Sheet1' })
      if (code === 'feishu.bitable_read') Object.assign(config, { app_token: 'app1', table_id: 'tbl1' })
      if (code === 'feishu.bitable_write') Object.assign(config, { rows: [], app_token: 'app1', table_id: 'tbl1' })
      const result = await host.validateNode(code, config)
      expect(result.some((item) => item.field === 'lark_app' || item.message.includes('lark_app')), code).toBe(true)
    }
    await host.dispose()
  })
})
