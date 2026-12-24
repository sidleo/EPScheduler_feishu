/**
 * @epscheduler/plugin-feishu 独立黑盒集成测试（不 import 产品实现）：
 * - 用 sibling ../EPScheduler_v1 的 plugin-tooling 打包本仓库 → 离线 bundle → install-bundle 安装到隔离 server
 * - 依赖 sibling ../EPScheduler_v1 已构建（apps/server 与 packages/plugin-tooling）
 * - EPS_FEISHU_BASE_URL 指向本地 fake 飞书（本仓库 tests/helpers/fake-feishu.ts），不访问真实外网
 * - 覆盖：清单/节点目录/schema、feishu.message 校验与 skip/send/真实发送/错误映射/脱敏、
 *   feishu.sheets metainfo/read/replace/clear（值转换、range 优先级、last_col 清理旧行、skip_if_same、
 *   min/max、sync_filter_range、测试通道预览不发请求）、feishu.bitable_read（field_names/filter/分页/max_records/
 *   output_key/重复 token 终止）、feishu.bitable_write（新节点 schema/空行拒绝/测试预览）、缺凭据与 token 缓存。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk, type ApiResponse } from '../../../EPScheduler_v1/tests/helpers/client.ts'
import { makeDraft, uniqueCode, type JobDraft } from '../../../EPScheduler_v1/tests/helpers/fixtures.ts'
import { REPO_ROOT, startInstance, TEST_ADMIN, waitFor, type ServerInstance } from '../../../EPScheduler_v1/tests/helpers/harness.ts'
import { startFakeFeishu, type FakeFeishu } from '../helpers/fake-feishu.ts'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const PKG = '@epscheduler/plugin-feishu'
const VERSION = '1.2.2'
const APP_ID = 'cli_fake_test_app'
const APP_SECRET = 'fake_app_secret_value_9f3a7c'
const TOKEN_PREFIX = 'fake-tenant-token'

let fake: FakeFeishu
let server: ServerInstance
let noCredServer: ServerInstance
let admin: ApiClient
let noCredAdmin: ApiClient
let releaseDir: string
const tempDirs: string[] = []

const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

beforeAll(async () => {
  // 1) 构建本仓库（若缺 dist/源码更新）+ 用 sibling plugin-tooling CLI 打成临时离线 bundle
  const feishuDir = PLUGIN_ROOT
  const cli = join(REPO_ROOT, 'packages/plugin-tooling/dist/cli.js')
  if (!existsSync(cli)) {
    throw new Error('Missing sibling EPScheduler_v1 build: packages/plugin-tooling/dist/cli.js (run pnpm build in ../EPScheduler_v1 first)')
  }
  // dist 缺失或源码有更新时重建，避免打包到过期 dist
  const distEntry = join(feishuDir, 'dist/index.js')
  const srcFiles = existsSync(join(feishuDir, 'src'))
    ? readdirSync(join(feishuDir, 'src')).filter((f) => f.endsWith('.ts')).map((f) => join(feishuDir, 'src', f))
    : []
  const distStale =
    !existsSync(distEntry) || srcFiles.some((f) => statSync(f).mtimeMs > statSync(distEntry).mtimeMs)
  if (distStale) {
    execFileSync('pnpm', ['build'], { cwd: PLUGIN_ROOT, stdio: 'pipe' })
  }
  releaseDir = mkdtempSync(join(tmpdir(), 'eps-feishu-test-release-'))
  tempDirs.push(releaseDir)
  execFileSync(
    process.execPath,
    [cli, 'pack', '--repo', PLUGIN_ROOT, '--out', releaseDir, '--release', VERSION, '--clean'],
    { cwd: PLUGIN_ROOT, stdio: 'pipe' },
  )
  expect(existsSync(join(releaseDir, 'eps-plugins.json'))).toBe(true)

  // 2) fake 飞书 + 带凭据的隔离实例
  fake = await startFakeFeishu({ appId: APP_ID, appSecret: APP_SECRET, tokenPrefix: TOKEN_PREFIX, expireSeconds: 7200 })
  server = await startInstance({
    env: { EPS_FEISHU_BASE_URL: fake.baseUrl, EPS_FEISHU_APP_ID: APP_ID, EPS_FEISHU_APP_SECRET: APP_SECRET },
  })
  admin = new ApiClient(server.baseUrl)
  await admin.loginAdmin('cookie')

  // 3) 无飞书凭据的隔离实例（验证 test_mode=skip 无需凭据、真实执行报缺凭据）
  noCredServer = await startInstance({ env: { EPS_FEISHU_BASE_URL: fake.baseUrl } })
  noCredAdmin = new ApiClient(noCredServer.baseUrl)
  await noCredAdmin.loginAdmin('cookie')

  // 4) 两个实例都通过离线 bundle 安装插件
  for (const client of [admin, noCredAdmin]) {
    const resolved = await client.post('/api/plugins/resolve-bundle', { path: releaseDir })
    expect(resolved.status, `resolve-bundle：${describeResponse(resolved)}`).toBe(200)
    const cand = resolved.body.plugins.find((p: any) => p.name === PKG)
    expect(cand, 'bundle 应包含 @epscheduler/plugin-feishu').toBeTruthy()
    expect(cand.version).toBe(VERSION)
    const installed = await client.post('/api/plugins/install-bundle', {
      path: releaseDir,
      package: PKG,
      confirm: true,
      expected: { commit: resolved.body.release.commit, sha256: cand.sha256 },
    })
    expect([200, 201], `install-bundle：${describeResponse(installed)}`).toContain(installed.status)
    expect(installed.body.status).toBe('active')
  }

  // 5) 电子表格夹具
  fake.addSpreadsheet(
    'sht_test_1',
    [
      { sheetId: 'sid1', title: 'Data', rowCount: 6, columnCount: 4 },
      { sheetId: 'sid2', title: 'Trim', rowCount: 6, columnCount: 3 },
    ],
    {
      // 真实旧网关形状：output.sheets[].filters[]，sheet 级筛选 filter_id == sheet_id，规则在 details.rules
      sid1: [{ filter_id: 'sid1', details: { rules: [{ field: 'status', condition: 'contains', value: ['on'] }] } }],
    },
  )
  fake.setCells('sht_test_1', 'sid1', 1, 1, [
    ['name', 'count', 'flag', 'wrapped'],
    ['alpha', 2, true, 'inner'],
    ['beta', null, false, null],
  ])
  fake.setCells('sht_test_1', 'sid2', 1, 1, [
    ['h1', 'h2', 'h3'],
    ['r2a', 'r2b', 'r2c'],
    ['r3a', 'r3b', 'r3c'],
    ['r4a', 'r4b', 'r4c'],
  ])

  // 6) 多维表格夹具
  const records = [
    { record_id: 'rec1', fields: { name: 'a', status: 'on' } },
    { record_id: 'rec2', fields: { name: 'b', status: 'off' } },
    { record_id: 'rec3', fields: { name: 'c', status: 'on' } },
    { record_id: 'rec4', fields: { name: 'd', status: 'on' } },
    { record_id: 'rec5', fields: { name: 'e', status: 'off' } },
  ]
  fake.setBitable('app_test', 'tbl_test', records, { maxPerPage: 2 })
  fake.setBitable('app_loop', 'tbl_loop', records, { maxPerPage: 2, repeatToken: 'same-token' })
}, 90_000)

afterAll(async () => {
  for (const s of [server, noCredServer]) {
    if (s) {
      await s.stop()
      s.cleanup()
    }
  }
  if (fake) await fake.close()
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true })
}, 30_000)

function nodeDraft(node: { nodeKey?: string; typeCode: string; config: Record<string, unknown> }): JobDraft {
  return makeDraft({
    graph: {
      nodes: [{ nodeKey: node.nodeKey ?? 'n1', typeCode: node.typeCode, title: node.typeCode, config: node.config }],
      edges: [],
      hooks: [],
    },
  })
}

async function validateNode(client: ApiClient, jobCode: string, node: { nodeKey?: string; typeCode: string; config: Record<string, unknown> }): Promise<ApiResponse> {
  return client.post(`/api/jobs/${jobCode}/validate`, nodeDraft(node))
}

/** 创建作业 + 保存草稿（不发布；test 模式运行当前 draft）。 */
async function createJobWithDraft(client: ApiClient, draft: JobDraft): Promise<string> {
  const code = uniqueCode('feishu')
  const create = await client.post('/api/jobs', { code, name: `feishu ${code}` })
  expect(create.status, `创建作业：${describeResponse(create)}`).toBe(201)
  const put = await client.put(`/api/jobs/${code}`, draft)
  expect(put.status, `保存草稿：${describeResponse(put)}`).toBe(200)
  return code
}

async function runAndWait(client: ApiClient, code: string, mode: 'test' | 'real', timeoutMs = 20_000): Promise<any> {
  const res = await client.post(`/api/jobs/${code}/runs`, { mode, params: {} })
  expect(res.status, `触发 ${mode} 运行：${describeResponse(res)}`).toBe(201)
  return waitFor(
    async () => {
      const cur = await client.get(`/api/runs/${code}/${res.body.runSeq}`)
      if (cur.status !== 200) return undefined
      return TERMINAL.includes(cur.body.status) ? cur.body : undefined
    },
    { timeoutMs, intervalMs: 100, label: `${mode} run ${code}/${res.body.runSeq}` },
  )
}

async function runNode(
  client: ApiClient,
  node: { nodeKey?: string; typeCode: string; config: Record<string, unknown> },
  mode: 'test' | 'real',
): Promise<{ code: string; run: any; node: any; errorText: string }> {
  const code = await createJobWithDraft(client, nodeDraft(node))
  if (mode === 'real') {
    // 正式运行要求先发布修订（测试通道直接跑当前 draft）
    const pub = await client.post(`/api/jobs/${code}/publish`, { message: 'feishu blackbox test' })
    expect(pub.status, `发布修订：${describeResponse(pub)}`).toBe(200)
  }
  const run = await runAndWait(client, code, mode)
  const nodeRun = run.nodes.find((n: any) => n.nodeKey === (node.nodeKey ?? 'n1'))
  const errorText = [run.error ?? '', nodeRun?.error ?? ''].join('\n')
  return { code, run, node: nodeRun, errorText }
}

function expectNoSecretOrToken(errorText: string): void {
  expect(errorText, '错误信息不得包含 app secret').not.toContain(APP_SECRET)
  for (const token of fake.issuedTokens) {
    expect(errorText, '错误信息不得包含 tenant_access_token').not.toContain(token)
  }
}

describe('插件安装与节点目录（飞书）', () => {
  it('离线安装 1.2.2：安装信息、4 个 feishu 节点、展示名/sideEffects/plugin meta、严格 schema 且无 lark_app', async () => {
    const plugins = await admin.get('/api/plugins')
    expect(plugins.status, describeResponse(plugins)).toBe(200)
    const info = plugins.body.items.find((p: any) => p.name === PKG)
    expect(info, '插件列表应包含 @epscheduler/plugin-feishu').toBeTruthy()
    expect(info).toMatchObject({
      name: PKG,
      version: VERSION,
      activeVersion: VERSION,
      enabled: true,
      status: 'active',
      error: null,
      displayName: '飞书节点',
      description: '发送飞书消息、读写飞书电子表格与读写飞书多维表格的通用节点',
      permissions: ['network', 'host-environment'],
    })
    expect([...info.nodes].map((n: any) => n.code).sort()).toEqual(['feishu.bitable_read', 'feishu.bitable_write', 'feishu.message', 'feishu.sheets'])

    const nt = await admin.get('/api/nodetypes')
    expect(nt.status, describeResponse(nt)).toBe(200)
    const feishuNodes = nt.body.items.filter((i: any) => String(i.code).startsWith('feishu.'))
    expect(feishuNodes.map((i: any) => i.code).sort()).toEqual(['feishu.bitable_read', 'feishu.bitable_write', 'feishu.message', 'feishu.sheets'])

    const expected: Record<string, { displayName: string; sideEffects: boolean; props: string[] }> = {
      'feishu.message': {
        displayName: '发送飞书消息',
        sideEffects: true,
        props: ['chat_id', 'msg_type', 'text', 'card', 'test_mode'],
      },
      'feishu.sheets': {
        displayName: '飞书电子表格',
        sideEffects: true,
        props: [
          'spreadsheet_token', 'sheet_name', 'op', 'start_row', 'last_col', 'end_row', 'range',
          'values', 'columns', 'skip_if_same', 'sync_filter_range', 'min_rows', 'max_rows',
        ],
      },
      'feishu.bitable_read': {
        displayName: '读取飞书多维表格',
        sideEffects: false,
        props: ['app_token', 'table_id', 'field_names', 'filter_formula', 'filter_conditions', 'filter_conjunction', 'max_records', 'output_key', 'output_format'],
      },
      'feishu.bitable_write': {
        displayName: '写入飞书多维表格',
        sideEffects: true,
        props: [
          'rows', 'app_token', 'table_id', 'write_mode', 'update_keys', 'sort_field', 'sort_desc',
          'expect_rows', 'min_rows', 'max_rows', 'allow_empty', 'preview_limit', 'timezone',
        ],
      },
    }
    for (const item of feishuNodes) {
      const exp = expected[item.code]!
      expect(exp, `未预期的 feishu 节点 ${item.code}`).toBeTruthy()
      expect(item.available, `${item.code} 应可用：${JSON.stringify(item)}`).toBe(true)
      expect(item.displayName, `${item.code}.displayName`).toBe(exp.displayName)
      expect(item.sideEffects, `${item.code}.sideEffects`).toBe(exp.sideEffects)
      expect(item.category).toBe('feishu')
      expect(item.version).toBe(VERSION)
      expect(item.plugin, `${item.code}.plugin`).toEqual({ name: PKG, version: VERSION })
      expect(item.configSchema, `${item.code}.configSchema`).toBeTruthy()
      expect(item.configSchema.type).toBe('object')
      expect(item.configSchema.additionalProperties).toBe(false)
      const props = Object.keys(item.configSchema.properties ?? {})
      for (const p of exp.props) expect(props, `${item.code} 缺配置字段 ${p}`).toContain(p)
      expect(props, `${item.code} 不应含 lark_app`).not.toContain('lark_app')
      expect(JSON.stringify(item.configSchema), `${item.code} schema 不应含 lark_app`).not.toContain('lark_app')
    }

    // task-87：4 个 feishu 节点关键字段含精简 x-help（非空单行 <=60 字）；完整技术 description 保留
    const helpFields: Record<string, string[]> = {
      'feishu.message': ['chat_id', 'text', 'card', 'test_mode'],
      'feishu.sheets': ['spreadsheet_token', 'sheet_name', 'op', 'range', 'values', 'min_rows', 'max_rows'],
      'feishu.bitable_read': ['app_token', 'table_id', 'field_names', 'filter_formula', 'filter_conditions', 'filter_conjunction', 'max_records', 'output_key', 'output_format'],
      'feishu.bitable_write': ['rows', 'app_token', 'table_id', 'write_mode', 'update_keys', 'expect_rows', 'min_rows', 'max_rows', 'allow_empty', 'timezone'],
    }
    for (const item of feishuNodes) {
      const props = item.configSchema.properties ?? {}
      for (const field of helpFields[item.code] ?? []) {
        const prop = props[field]
        expect(prop, `${item.code}.${field} 存在`).toBeTruthy()
        expect(typeof prop['x-help'], `${item.code}.${field} x-help 应为 string`).toBe('string')
        expect(prop['x-help'].trim().length, `${item.code}.${field} x-help 非空`).toBeGreaterThan(0)
        expect(prop['x-help'].includes('\n'), `${item.code}.${field} x-help 单行`).toBe(false)
        expect([...prop['x-help']].length, `${item.code}.${field} x-help <=60 字：${prop['x-help']}`).toBeLessThanOrEqual(60)
        expect(typeof prop.description, `${item.code}.${field} 保留 description`).toBe('string')
        expect(prop.description.trim().length).toBeGreaterThan(0)
        expect(prop.description, `${item.code}.${field} description 不应被 x-help 替换`).not.toBe(prop['x-help'])
      }
    }
    function countHelpKeys(value: unknown): number {
      if (Array.isArray(value)) return value.reduce((sum, item) => sum + countHelpKeys(item), 0)
      if (value && typeof value === 'object') {
        return Object.entries(value as Record<string, unknown>).reduce(
          (sum, [key, child]) => sum + (key === 'x-help' ? 1 : 0) + countHelpKeys(child),
          0,
        )
      }
      return 0
    }
    expect(
      countHelpKeys(feishuNodes.map((item: any) => item.configSchema)),
      'feishu 4 节点运行时下发 x-help 字段总数',
    ).toBe(41)

    // 旧含 lark_app 草稿校验应失败（not allowed）
    const jobCode = uniqueCode('feishu-larkapp')
    expect((await admin.post('/api/jobs', { code: jobCode, name: 'lark_app legacy' })).status).toBe(201)
    const legacyCases: { typeCode: string; config: Record<string, unknown> }[] = [
      { typeCode: 'feishu.message', config: { chat_id: 'oc_x', text: 'hi', lark_app: 'legacy' } },
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'metainfo', lark_app: 'legacy' } },
      { typeCode: 'feishu.bitable_read', config: { app_token: 'app_x', table_id: 'tbl_x', lark_app: 'legacy' } },
      { typeCode: 'feishu.bitable_write', config: { rows: [{ name: 'a' }], app_token: 'app_x', table_id: 'tbl_x', lark_app: 'legacy' } },
    ]
    for (const lc of legacyCases) {
      const res = await validateNode(admin, jobCode, lc)
      expect(res.status, `${lc.typeCode} lark_app validate：${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `${lc.typeCode} 含 lark_app 应校验失败：${res.text}`).toBe(false)
      const errors = (res.body.issues ?? []).filter((i: any) => i.level === 'error')
      expect(errors.length, `${lc.typeCode} 应有 error issue：${res.text}`).toBeGreaterThan(0)
      expect(
        errors.some((i: any) => JSON.stringify(i).includes('lark_app')),
        `${lc.typeCode} 校验问题应指出 lark_app：${res.text}`,
      ).toBe(true)
    }
  })
})

describe('feishu.message 校验与执行', () => {
  it('validate：text 空白必填；interactive card 非空且须为 JSON 对象（数组/非法字符串拒绝）；合法配置通过', async () => {
    const jobCode = uniqueCode('feishu-msg-validate')
    expect((await admin.post('/api/jobs', { code: jobCode, name: 'msg validate' })).status).toBe(201)
    const invalid: { name: string; config: Record<string, unknown> }[] = [
      { name: '缺 chat_id', config: { text: 'hi' } },
      { name: 'text 为空', config: { chat_id: 'oc_x', msg_type: 'text', text: '' } },
      { name: 'text 默认空（未提供 text）', config: { chat_id: 'oc_x' } },
      { name: 'text 仅空白', config: { chat_id: 'oc_x', msg_type: 'text', text: '   \n ' } },
      { name: 'interactive 无 card', config: { chat_id: 'oc_x', msg_type: 'interactive' } },
      { name: 'interactive card 数组', config: { chat_id: 'oc_x', msg_type: 'interactive', card: [] } },
      { name: 'interactive card 非法 JSON 字符串', config: { chat_id: 'oc_x', msg_type: 'interactive', card: '{not-json' } },
      { name: 'interactive card 普通字符串非 JSON（非模板）', config: { chat_id: 'oc_x', msg_type: 'interactive', card: 'plain-card' } },
      { name: 'interactive card JSON 字符串是数组', config: { chat_id: 'oc_x', msg_type: 'interactive', card: '[1,2]' } },
      { name: 'interactive card JSON 字符串是标量', config: { chat_id: 'oc_x', msg_type: 'interactive', card: '"text"' } },
      { name: '非法 msg_type', config: { chat_id: 'oc_x', msg_type: 'post', text: 'hi' } },
      { name: '非法 test_mode', config: { chat_id: 'oc_x', text: 'hi', test_mode: 'always' } },
    ]
    for (const c of invalid) {
      const res = await validateNode(admin, jobCode, { typeCode: 'feishu.message', config: c.config })
      expect(res.status, `${c.name} validate：${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `${c.name} 应校验失败：${res.text}`).toBe(false)
      expect((res.body.issues ?? []).some((i: any) => i.level === 'error'), `${c.name} 应有 error issue：${res.text}`).toBe(true)
    }
    const valid: Record<string, unknown>[] = [
      { chat_id: 'oc_x', msg_type: 'text', text: 'hello' },
      { chat_id: 'oc_x', msg_type: 'interactive', card: { config: { wide_screen_mode: true }, elements: [] } },
      { chat_id: 'oc_x', msg_type: 'interactive', card: '{"elements":[]}' },
    ]
    for (const config of valid) {
      const res = await validateNode(admin, jobCode, { typeCode: 'feishu.message', config })
      expect(res.status, describeResponse(res)).toBe(200)
      expect(res.body.ok, `合法配置 ${JSON.stringify(config)} 应通过校验：${res.text}`).toBe(true)
    }

    // 1.0.1 回归：card 字符串含 ${ 的模板在 validate 时跳过 JSON.parse（运行期插值后再解析/发送）。
    // 变量引用需有合法来源（defaultParams 或上游节点输出），否则 core 变量校验会报 unknown_variable。
    const pushNode = (card: string) => ({
      nodeKey: 'n1',
      typeCode: 'feishu.message',
      title: '模板卡片',
      config: { chat_id: 'oc_x', msg_type: 'interactive', card },
    })
    const templateDrafts = [
      makeDraft({
        defaultParams: { card: '{"elements":[]}' },
        graph: { nodes: [pushNode('${card}')], edges: [], hooks: [] },
      }),
      makeDraft({
        graph: {
          nodes: [{ nodeKey: 'push', typeCode: 'general.noop', title: 'push', config: { message: 'hello' } }, pushNode('${push.data.card}')],
          edges: [{ fromNodeKey: 'push', toNodeKey: 'n1' }],
          hooks: [],
        },
      }),
      makeDraft({
        graph: {
          nodes: [{ nodeKey: 'push', typeCode: 'general.noop', title: 'push', config: { message: 'hello' } }, pushNode('{"header":{"title":{"content":"${push.data.card}"}}}')],
          edges: [{ fromNodeKey: 'push', toNodeKey: 'n1' }],
          hooks: [],
        },
      }),
    ]
    for (const draft of templateDrafts) {
      const res = await admin.post(`/api/jobs/${jobCode}/validate`, draft)
      expect(res.status, `模板 card validate：${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `模板 card 应通过校验（validate 跳过 JSON.parse）：${res.text}`).toBe(true)
    }
  })

  it('token API 错误映射（首次取 token 失败）：错误含 tenant_access_token/code/msg/log_id，不泄露 secret/token', async () => {
    expect(fake.tokenCalls, '本用例应运行在 token 缓存为空时').toBe(0)
    fake.failNext({
      pathIncludes: '/open-apis/auth/v3/tenant_access_token/internal',
      status: 200,
      body: { code: 10003, msg: 'invalid app credentials', log_id: 'log_tok_1' },
    })
    const { run, errorText } = await runNode(admin, { typeCode: 'feishu.message', config: { chat_id: 'oc_chat_0', text: 'token-fail' } }, 'real')
    expect(run.status, `token 失败应使节点失败：${JSON.stringify(run)}`).toBe('failed')
    expect(errorText).toContain('tenant_access_token')
    expect(errorText).toContain('code=10003')
    expect(errorText).toContain('invalid app credentials')
    expect(errorText).toContain('log_id=log_tok_1')
    expectNoSecretOrToken(errorText)
    expect(errorText, 'token 失败不应包含 secret').not.toContain(APP_SECRET)
    expect(fake.tokenCalls).toBe(1)
    expect(fake.issuedTokens.length, '失败的 token 请求不应签发 token').toBe(0)
  })

  it('真实发送 text：请求顺序/token 请求体/messages 路径 query 与 Bearer/body/content，输出与 token 进程内缓存', async () => {
    fake.clearRequests()
    const tokenCallsBefore = fake.tokenCalls
    const { run, node, errorText } = await runNode(
      admin,
      { typeCode: 'feishu.message', config: { chat_id: '  oc_chat_1  ', msg_type: 'text', text: 'hello' } },
      'real',
    )
    expect(run.status, `真实发送应成功：${JSON.stringify(run)} ${errorText}`).toBe('success')
    expect(node.output).toEqual({ message_id: 'om_fake_1', msg_type: 'text', chat_id: 'oc_chat_1' })

    // 先 token（带 app_id/app_secret）再 messages
    expect(fake.tokenCalls, '首次真实调用应请求一次 token').toBe(tokenCallsBefore + 1)
    expect(fake.issuedTokens.length).toBe(1)
    const tokenReq = fake.requests.find((r) => r.path === '/open-apis/auth/v3/tenant_access_token/internal')
    expect(tokenReq, '应请求 tenant_access_token').toBeTruthy()
    expect(tokenReq!.method).toBe('POST')
    expect(tokenReq!.body).toEqual({ app_id: APP_ID, app_secret: APP_SECRET })
    const msgReq = fake.requests.find((r) => r.path === '/open-apis/im/v1/messages')
    expect(msgReq, '应请求发送消息').toBeTruthy()
    expect(msgReq!.method).toBe('POST')
    expect(msgReq!.query).toEqual({ receive_id_type: 'chat_id' })
    expect(msgReq!.headers.authorization).toBe(`Bearer ${fake.issuedTokens[0]}`)
    expect(msgReq!.body).toEqual({
      receive_id: 'oc_chat_1',
      msg_type: 'text',
      content: JSON.stringify({ text: 'hello' }),
    })

    // 第二次调用复用进程内 token 缓存：只发 messages，不再取 token
    fake.clearRequests()
    const second = await runNode(admin, { typeCode: 'feishu.message', config: { chat_id: 'oc_chat_2', text: 'second' } }, 'real')
    expect(second.run.status, JSON.stringify(second.run)).toBe('success')
    expect(fake.tokenCalls, 'token 应被缓存复用，不重复请求').toBe(tokenCallsBefore + 1)
    expect(fake.requests.some((r) => r.path.includes('/tenant_access_token/')), '第二次不应再取 token').toBe(false)
    expect(fake.requests.filter((r) => r.path === '/open-apis/im/v1/messages')).toHaveLength(1)
    expect(fake.messages).toHaveLength(1)
    expect(fake.messages[0]).toMatchObject({ receive_id: 'oc_chat_2', msg_type: 'text' })
  })

  it('真实发送 interactive 卡片（对象与 JSON 字符串）：msg_type=interactive，content 为卡片 JSON 字符串', async () => {
    fake.clearRequests()
    const card = { config: { wide_screen_mode: true }, header: { title: { tag: 'plain_text', content: 'T' } }, elements: [] }
    const r1 = await runNode(
      admin,
      { typeCode: 'feishu.message', config: { chat_id: 'oc_card_1', msg_type: 'interactive', card } },
      'real',
    )
    expect(r1.run.status, JSON.stringify(r1.run)).toBe('success')
    expect(r1.node.output).toEqual({ message_id: 'om_fake_1', msg_type: 'interactive', chat_id: 'oc_card_1' })
    expect(fake.messages[0].msg_type).toBe('interactive')
    expect(fake.messages[0].content).toBe(JSON.stringify(card))

    const r2 = await runNode(
      admin,
      { typeCode: 'feishu.message', config: { chat_id: 'oc_card_2', msg_type: 'interactive', card: JSON.stringify(card) } },
      'real',
    )
    expect(r2.run.status, JSON.stringify(r2.run)).toBe('success')
    expect(fake.messages[1].msg_type).toBe('interactive')
    expect(JSON.parse(fake.messages[1].content)).toEqual(card)
    expect(fake.messages[1].receive_id).toBe('oc_card_2')
  })

  it('测试通道：test_mode=skip（默认）不发请求返回预览；test_mode=send 在测试通道真实发送', async () => {
    // skip 预览
    fake.clearRequests()
    const skip = await runNode(
      admin,
      { typeCode: 'feishu.message', config: { chat_id: 'oc_skip', msg_type: 'text', text: 'preview-only' } },
      'test',
    )
    expect(skip.run.status, `skip 预览应成功：${JSON.stringify(skip.run)}`).toBe('success')
    expect(skip.node.output).toEqual({
      skipped: true,
      msg_type: 'text',
      content: JSON.stringify({ text: 'preview-only' }),
    })
    expect(fake.requests, 'test_mode=skip 不得发出任何请求（含 token）').toHaveLength(0)

    // skip + interactive 卡片预览
    const card = { elements: [] }
    const skipCard = await runNode(
      admin,
      { typeCode: 'feishu.message', config: { chat_id: 'oc_skip', msg_type: 'interactive', card, test_mode: 'skip' } },
      'test',
    )
    expect(skipCard.run.status).toBe('success')
    expect(skipCard.node.output).toMatchObject({ skipped: true, msg_type: 'interactive', content: JSON.stringify(card) })
    expect(fake.requests).toHaveLength(0)

    // test_mode=send：测试通道真实发送
    const send = await runNode(
      admin,
      { typeCode: 'feishu.message', config: { chat_id: 'oc_test_send', msg_type: 'text', text: 'via-test', test_mode: 'send' } },
      'test',
    )
    expect(send.run.status, `test_mode=send 应成功：${JSON.stringify(send.run)} ${send.errorText}`).toBe('success')
    expect(send.node.output).toEqual({ message_id: 'om_fake_1', msg_type: 'text', chat_id: 'oc_test_send' })
    expect(fake.messages).toHaveLength(1)
    expect(JSON.parse(fake.messages[0].content)).toEqual({ text: 'via-test' })
  })

  it('API 错误映射：HTTP 200 code!=0 与 HTTP 非 2xx 都失败，错误含 API 名/code/msg/log_id 且不泄露 secret/token', async () => {
    // 1) HTTP 200 + code != 0（body.log_id）
    fake.failNext({
      pathIncludes: '/open-apis/im/v1/messages',
      status: 200,
      body: { code: 230001, msg: 'chat not found', log_id: 'log_msg_body' },
    })
    const r1 = await runNode(admin, { typeCode: 'feishu.message', config: { chat_id: 'oc_bad', text: 'x' } }, 'real')
    expect(r1.run.status, JSON.stringify(r1.run)).toBe('failed')
    expect(r1.errorText).toContain('飞书 API 发送消息 失败')
    expect(r1.errorText).toContain('code=230001')
    expect(r1.errorText).toContain('chat not found')
    expect(r1.errorText).toContain('log_id=log_msg_body')
    expectNoSecretOrToken(r1.errorText)

    // 2) 非 2xx：HTTP 502 + 响应头 x-tt-logid
    fake.failNext({
      pathIncludes: '/open-apis/im/v1/messages',
      status: 502,
      headers: { 'x-tt-logid': 'log_hdr_502' },
      body: { code: 500, msg: 'bad gateway' },
    })
    const r2 = await runNode(admin, { typeCode: 'feishu.message', config: { chat_id: 'oc_bad2', text: 'y' } }, 'real')
    expect(r2.run.status, JSON.stringify(r2.run)).toBe('failed')
    expect(r2.errorText).toContain('飞书 API 发送消息 失败')
    expect(r2.errorText).toContain('HTTP 502')
    expect(r2.errorText).toContain('bad gateway')
    expect(r2.errorText).toContain('log_id=log_hdr_502')
    expectNoSecretOrToken(r2.errorText)
  })
})

describe('凭据缺失隔离（无 EPS_FEISHU_* 实例）', () => {
  it('test_mode=skip 无需凭据且不发请求；真实发送 / test_mode=send / sheets read / bitable read 报清晰缺凭据错误', async () => {
    const before = fake.requests.length
    const skip = await runNode(
      noCredAdmin,
      { typeCode: 'feishu.message', config: { chat_id: 'oc_smoke', msg_type: 'text', text: 'smoke', test_mode: 'skip' } },
      'test',
    )
    expect(skip.run.status, `无凭据 skip 试运行应成功：${JSON.stringify(skip.run)}`).toBe('success')
    expect(skip.node.output).toMatchObject({ skipped: true, msg_type: 'text', content: JSON.stringify({ text: 'smoke' }) })
    expect(fake.requests.length, 'skip 不读凭据不访问网络').toBe(before)

    const real = await runNode(noCredAdmin, { typeCode: 'feishu.message', config: { chat_id: 'oc_smoke', text: 'smoke' } }, 'real')
    expect(real.run.status).toBe('failed')
    expect(real.errorText).toContain('缺少飞书应用凭据')
    expect(real.errorText).toContain('EPS_FEISHU_APP_ID')
    expect(real.errorText).toContain('EPS_FEISHU_APP_SECRET')

    const send = await runNode(
      noCredAdmin,
      { typeCode: 'feishu.message', config: { chat_id: 'oc_smoke', text: 'smoke', test_mode: 'send' } },
      'test',
    )
    expect(send.run.status).toBe('failed')
    expect(send.errorText).toContain('缺少飞书应用凭据')

    // sheets read / metainfo 测试通道真实只读 → 需要凭据
    const read = await runNode(
      noCredAdmin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'read' } },
      'test',
    )
    expect(read.run.status).toBe('failed')
    expect(read.errorText).toContain('缺少飞书应用凭据')

    // replace 测试通道仅预览 → 无需凭据
    const preview = await runNode(
      noCredAdmin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'replace', range: 'A2:B2', values: [['x', 'y']] } },
      'test',
    )
    expect(preview.run.status, `无凭据 replace 预览应成功：${JSON.stringify(preview.run)}`).toBe('success')
    expect(preview.node.output).toMatchObject({ skipped: true, changed: false, rows_written: 0, sheet_id: '' })

    // bitable 为纯读取（sideEffects=false）→ 测试通道真实执行，需要凭据
    const bitable = await runNode(
      noCredAdmin,
      { typeCode: 'feishu.bitable_read', config: { app_token: 'app_test', table_id: 'tbl_test' } },
      'test',
    )
    expect(bitable.run.status).toBe('failed')
    expect(bitable.errorText).toContain('缺少飞书应用凭据')

    expect(fake.requests.length, '缺凭据失败场景不得访问飞书').toBe(before)
  })
})

describe('feishu.sheets 校验、只读与写入', () => {
  it('validate：非 metainfo 需 sheet_name；min_rows<=max_rows；last_col/range 格式；values/columns 类型；clear 缺范围', async () => {
    const jobCode = uniqueCode('feishu-sheet-validate')
    expect((await admin.post('/api/jobs', { code: jobCode, name: 'sheets validate' })).status).toBe(201)
    const invalid: { name: string; config: Record<string, unknown> }[] = [
      { name: 'read 缺 sheet_name', config: { spreadsheet_token: 'sht_x', op: 'read' } },
      { name: 'replace 缺 sheet_name', config: { spreadsheet_token: 'sht_x', op: 'replace', values: [['a']] } },
      { name: 'min_rows > max_rows', config: { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'replace', min_rows: 5, max_rows: 2 } },
      { name: 'last_col 非法', config: { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'replace', last_col: 'A1' } },
      { name: 'range 非法', config: { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'read', range: 'not-a-range' } },
      { name: 'range 行号为 0', config: { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'read', range: 'A0:B2' } },
      { name: 'values 非数组/字符串', config: { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'replace', values: 123 } },
      { name: 'columns 含非字符串', config: { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'replace', values: [{ a: 1 }], columns: ['a', 2] } },
      { name: '缺 spreadsheet_token', config: { sheet_name: 'S', op: 'metainfo' } },
      { name: '非法 op', config: { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'write' } },
    ]
    for (const c of invalid) {
      const res = await validateNode(admin, jobCode, { typeCode: 'feishu.sheets', config: c.config })
      expect(res.status, `${c.name} validate：${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `${c.name} 应校验失败：${res.text}`).toBe(false)
      expect((res.body.issues ?? []).some((i: any) => i.level === 'error'), `${c.name} 应有 error issue：${res.text}`).toBe(true)
    }
    const valid: Record<string, unknown>[] = [
      { spreadsheet_token: 'sht_x', op: 'metainfo' },
      { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'read' },
      { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'replace', values: [{ a: 1 }], columns: ['a'], min_rows: 1, max_rows: 3 },
      { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'replace', values: '[[\"a\"]]', range: 'A1:B2' },
      { spreadsheet_token: 'sht_x', sheet_name: 'S', op: 'clear', last_col: 'C', start_row: 2, end_row: 4 },
    ]
    for (const config of valid) {
      const res = await validateNode(admin, jobCode, { typeCode: 'feishu.sheets', config })
      expect(res.status, describeResponse(res)).toBe(200)
      expect(res.body.ok, `合法配置 ${JSON.stringify(config)} 应通过校验：${res.text}`).toBe(true)
    }
  })

  it('metainfo：全部表原样返回（sheet_id=""、计数 0）；按 sheet_name 解析；找不到工作表报错', async () => {
    const all = await runNode(admin, { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', op: 'metainfo' } }, 'test')
    expect(all.run.status, `metainfo 应成功：${JSON.stringify(all.run)} ${all.errorText}`).toBe('success')
    expect(all.node.output.sheets, 'metainfo 应把真实 camelCase 原始响应归一化为旧形状 sheet_id/title/row_count/column_count').toEqual([
      { sheet_id: 'sid1', title: 'Data', row_count: 6, column_count: 4 },
      { sheet_id: 'sid2', title: 'Trim', row_count: 6, column_count: 3 },
    ])
    expect(all.node.output.sheet_id, '未给 sheet_name 时取首表 sheet_id').toBe('sid1')
    expect(all.node.output.row_count, '未给 sheet_name 时取首表 row_count').toBe(6)
    expect(all.node.output.column_count, '未给 sheet_name 时取首表 column_count').toBe(4)

    const one = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'metainfo' } },
      'test',
    )
    expect(one.run.status, JSON.stringify(one.run)).toBe('success')
    expect(one.node.output).toMatchObject({ sheet_id: 'sid1', row_count: 6, column_count: 4 })
    expect(one.node.output.sheets).toHaveLength(2)

    const missing = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'NoSuchSheet', op: 'metainfo' } },
      'test',
    )
    expect(missing.run.status).toBe('failed')
    expect(missing.errorText).toContain('未找到工作表')
    expect(missing.errorText).toContain('Data')
  })

  it('read：显式 range、自动范围、start_row+last_col+end_row；bool→"1"/"0"、{value} 解包、{} / null→""、去尾部空行', async () => {
    const expectedRows = [
      ['name', 'count', 'flag', 'wrapped'],
      ['alpha', 2, '1', 'inner'],
      ['beta', '', '0', ''],
    ]
    // 显式 range
    fake.clearRequests()
    const explicit = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'read', range: 'A1:D6' } },
      'test',
    )
    expect(explicit.run.status, `read 显式 range 应成功：${JSON.stringify(explicit.run)} ${explicit.errorText}`).toBe('success')
    expect(explicit.node.output).toEqual({ rows: expectedRows, rowcount: 3, sheet_id: 'sid1' })
    let readCall = fake.toolCalls.filter((c) => c.tool === 'get_cell_ranges').pop()
    expect(readCall!.input).toMatchObject({
      excel_id: 'sht_test_1', sheet_name: 'Data', ranges: ['A1:D6'],
      cell_limit: 1000000000, max_chars: 50000000,
    })

    // 无 range/start/last/end：自动 A1:{column_count}{row_count}
    fake.clearRequests()
    const auto = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'read' } },
      'test',
    )
    expect(auto.run.status, JSON.stringify(auto.run)).toBe('success')
    expect(auto.node.output.rows).toEqual(expectedRows)
    readCall = fake.toolCalls.filter((c) => c.tool === 'get_cell_ranges').pop()
    expect(readCall!.input.ranges).toEqual(['A1:D6'])

    // start_row=2, last_col=C, end_row=3 → A2:C3
    fake.clearRequests()
    const partial = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'read', start_row: 2, last_col: 'C', end_row: 3 } },
      'test',
    )
    expect(partial.run.status, JSON.stringify(partial.run)).toBe('success')
    expect(partial.node.output).toEqual({ rows: [['alpha', 2, '1'], ['beta', '', '0']], rowcount: 2, sheet_id: 'sid1' })
    readCall = fake.toolCalls.filter((c) => c.tool === 'get_cell_ranges').pop()
    expect(readCall!.input.ranges).toEqual(['A2:C3'])

    // 显式 range 优先于自动范围字段
    fake.clearRequests()
    const priority = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'read', range: 'B2:C3', start_row: 2, last_col: 'D', end_row: 6 } },
      'test',
    )
    expect(priority.run.status, JSON.stringify(priority.run)).toBe('success')
    expect(priority.node.output).toEqual({ rows: [[2, '1'], ['', '0']], rowcount: 2, sheet_id: 'sid1' })
    readCall = fake.toolCalls.filter((c) => c.tool === 'get_cell_ranges').pop()
    expect(readCall!.input.ranges).toEqual(['B2:C3'])
  })

  it('测试通道：replace/clear 仅本地预览，不发任何请求（无凭据实例也可）；输出含 skipped 与 preview 字段', async () => {
    const before = fake.requests.length
    const replace = await runNode(
      noCredAdmin,
      {
        typeCode: 'feishu.sheets',
        config: {
          spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'replace', range: 'A2:B3',
          values: [['x', 'y']], min_rows: 1, max_rows: 5, skip_if_same: true, sync_filter_range: true,
        },
      },
      'test',
    )
    expect(replace.run.status, `replace 预览应成功：${JSON.stringify(replace.run)} ${replace.errorText}`).toBe('success')
    expect(replace.node.output).toMatchObject({
      skipped: true,
      changed: false,
      rows_written: 0,
      rowcount: 1,
      range: 'A2:B2',
      sheet_id: '',
    })
    expect(replace.node.output.preview).toMatchObject({
      op: 'replace',
      spreadsheet_token: 'sht_test_1',
      sheet_name: 'Data',
      range: 'A2:B2',
      rows: [['x', 'y']],
      rowcount: 1,
      skip_if_same: true,
      sync_filter_range: true,
      min_rows: 1,
      max_rows: 5,
    })

    const clear = await runNode(
      noCredAdmin,
      {
        typeCode: 'feishu.sheets',
        config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'clear', start_row: 2, last_col: 'C', end_row: 0 },
      },
      'test',
    )
    expect(clear.run.status, `clear 预览应成功：${JSON.stringify(clear.run)} ${clear.errorText}`).toBe('success')
    expect(clear.node.output).toMatchObject({ skipped: true, cleared_range: 'A2:C2', sheet_id: '' })
    expect(clear.node.output.preview).toMatchObject({
      op: 'clear',
      spreadsheet_token: 'sht_test_1',
      sheet_name: 'Data',
      last_col: 'C',
      start_row: 2,
      end_row: 0,
    })
    expect(fake.requests.length, 'replace/clear 测试通道预览不得访问网络').toBe(before)
  })

  it('replace 真实：显式 range 写入 set_cell_range（值转换/补空/JSON/对象数组+columns）；skip_if_same=false 未用 last_col 不读旧区', async () => {
    // 1) 二维数组：bool/数字/对象/null → 字符串
    fake.clearRequests()
    const r1 = await runNode(
      admin,
      {
        typeCode: 'feishu.sheets',
        config: {
          spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'replace', range: 'A2:D3',
          values: [['n1', 10, true, null], ['n2', 2.5, false, { k: 'v' }]], skip_if_same: false,
        },
      },
      'real',
    )
    expect(r1.run.status, `replace 应成功：${JSON.stringify(r1.run)} ${r1.errorText}`).toBe('success')
    expect(r1.node.output).toEqual({ changed: true, rows_written: 2, rowcount: 2, range: 'A2:D3', sheet_id: 'sid1' })
    expect(fake.toolCalls.some((c) => c.tool === 'get_cell_ranges'), 'skip_if_same=false 且未用 last_col 不应读旧区').toBe(false)
    const write1 = fake.toolCalls.find((c) => c.tool === 'set_cell_range')
    expect(write1!.kind).toBe('write')
    expect(write1!.input).toMatchObject({
      excel_id: 'sht_test_1',
      sheet_name: 'Data',
      range: 'A2:D3',
      cells: [
        [{ value: 'n1' }, { value: '10' }, { value: 'true' }, {}],
        [{ value: 'n2' }, { value: '2.5' }, { value: 'false' }, { value: '{"k":"v"}' }],
      ],
    })
    expect(fake.getCell('sht_test_1', 'sid1', 2, 1)).toBe('n1')
    expect(fake.getCell('sht_test_1', 'sid1', 3, 4)).toBe('{"k":"v"}')

    // 2) JSON 字符串 values + 一维原始值单行 + 对象数组 + columns
    fake.clearRequests()
    const r2 = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'replace', range: 'A2:B2', values: '[["j1","j2"]]', skip_if_same: false } },
      'real',
    )
    expect(r2.run.status, JSON.stringify(r2.run)).toBe('success')
    expect(r2.node.output).toMatchObject({ changed: true, rows_written: 1, rowcount: 1, range: 'A2:B2' })
    expect(fake.getCell('sht_test_1', 'sid1', 2, 1)).toBe('j1')
    expect(fake.getCell('sht_test_1', 'sid1', 2, 2)).toBe('j2')

    fake.clearRequests()
    const r3 = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'replace', range: 'A2:B3', values: [{ name: 'x', count: 1 }, { name: 'y', count: 2 }], columns: ['name', 'count'], skip_if_same: false } },
      'real',
    )
    expect(r3.run.status, JSON.stringify(r3.run)).toBe('success')
    expect(r3.node.output).toMatchObject({ changed: true, rows_written: 2, rowcount: 2, range: 'A2:B3' })
    expect(fake.getCell('sht_test_1', 'sid1', 2, 1)).toBe('x')
    expect(fake.getCell('sht_test_1', 'sid1', 2, 2)).toBe('1')
    expect(fake.getCell('sht_test_1', 'sid1', 3, 1)).toBe('y')
    expect(fake.getCell('sht_test_1', 'sid1', 3, 2)).toBe('2')

    fake.clearRequests()
    const r4 = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'replace', range: 'A2:D2', values: [1, true, null, 's'], skip_if_same: false } },
      'real',
    )
    expect(r4.run.status, JSON.stringify(r4.run)).toBe('success')
    expect(r4.node.output).toMatchObject({ changed: true, rows_written: 1, rowcount: 1, range: 'A2:D2' })
    expect(fake.getCell('sht_test_1', 'sid1', 2, 1)).toBe('1')
    expect(fake.getCell('sht_test_1', 'sid1', 2, 2)).toBe('true')
    // 空值按真实旧契约写为 {}，假网关按空单元格（删除）处理
    expect(fake.getCell('sht_test_1', 'sid1', 2, 3)).toBeUndefined()
    expect(fake.getCell('sht_test_1', 'sid1', 2, 4)).toBe('s')
  })

  it('replace 约束：min_rows/max_rows 违反与数据放不下显式 range 均失败且不写入', async () => {
    const cases: { name: string; config: Record<string, unknown>; expectText?: string }[] = [
      {
        name: 'min_rows 违反',
        config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'replace', range: 'A2:B2', values: [['only']], min_rows: 3, skip_if_same: false },
        expectText: 'min_rows',
      },
      {
        name: 'max_rows 违反',
        config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'replace', range: 'A2:B3', values: [['a'], ['b']], max_rows: 1, skip_if_same: false },
        expectText: 'max_rows',
      },
      {
        name: '数据放不下 range',
        config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'replace', range: 'A2:A2', values: [['a', 'b'], ['c', 'd']], skip_if_same: false },
        expectText: 'range',
      },
    ]
    for (const c of cases) {
      fake.clearRequests()
      const r = await runNode(admin, { typeCode: 'feishu.sheets', config: c.config }, 'real')
      expect(r.run.status, `${c.name} 应失败：${JSON.stringify(r.run)}`).toBe('failed')
      expect(r.errorText.toLowerCase(), `${c.name} 错误应说明原因：${r.errorText}`).toContain((c.expectText ?? '').toLowerCase())
      expect(fake.toolCalls.some((t) => t.tool === 'set_cell_range' || t.tool === 'clear_cell_range'), `${c.name} 失败时不应写入`).toBe(false)
    }
  })

  it('replace last_col：按列宽补空并先清除下方多余旧行；skip_if_same 相等则跳过写入', async () => {
    fake.clearRequests()
    const first = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Trim', op: 'replace', start_row: 2, last_col: 'C', values: [['only']] } },
      'real',
    )
    expect(first.run.status, `last_col replace 应成功：${JSON.stringify(first.run)} ${first.errorText}`).toBe('success')
    expect(first.node.output).toEqual({ changed: true, rows_written: 1, rowcount: 1, range: 'A2:C2', sheet_id: 'sid2' })
    const clearCall = fake.toolCalls.find((c) => c.tool === 'clear_cell_range')
    expect(clearCall, '应清除写入区下方多余旧行').toBeTruthy()
    expect(clearCall!.input).toMatchObject({ excel_id: 'sht_test_1', sheet_name: 'Trim', range: 'A3:C4', clear_type: 'contents' })
    const writeCall = fake.toolCalls.find((c) => c.tool === 'set_cell_range')
    expect(writeCall!.input).toMatchObject({
      excel_id: 'sht_test_1',
      sheet_name: 'Trim',
      range: 'A2:C2',
      cells: [[{ value: 'only' }, {}, {}]],
    })
    expect(fake.getCell('sht_test_1', 'sid2', 2, 1)).toBe('only')
    // 补空单元格按真实旧契约写为 {}，假网关存为空
    expect(fake.getCell('sht_test_1', 'sid2', 2, 2)).toBeUndefined()
    expect(fake.getCell('sht_test_1', 'sid2', 3, 1), '多余旧行 3 应被清除').toBeUndefined()
    expect(fake.getCell('sht_test_1', 'sid2', 4, 1), '多余旧行 4 应被清除').toBeUndefined()
    const clearIndex = fake.toolCalls.findIndex((c) => c.tool === 'clear_cell_range')
    const writeIndex = fake.toolCalls.findIndex((c) => c.tool === 'set_cell_range')
    expect(clearIndex, '清除多余旧行应在写入之前').toBeLessThan(writeIndex)

    // 再次相同数据：skip_if_same 命中，不写入也不清除
    fake.clearRequests()
    const second = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Trim', op: 'replace', start_row: 2, last_col: 'C', values: [['only']] } },
      'real',
    )
    expect(second.run.status, JSON.stringify(second.run)).toBe('success')
    expect(second.node.output).toEqual({ changed: false, rows_written: 0, rowcount: 1, range: 'A2:C2', sheet_id: 'sid2' })
    expect(fake.toolCalls.some((c) => c.tool === 'get_cell_ranges'), 'skip_if_same=true 应先读取旧区比较').toBe(true)
    expect(fake.toolCalls.some((c) => c.tool === 'set_cell_range'), '相同数据不应写入').toBe(false)
    expect(fake.toolCalls.some((c) => c.tool === 'clear_cell_range'), '相同数据不应清除').toBe(false)

    // last_col 模式无论 end_row 都扫描到工作表 row_count（旧契约）：显式 end_row=4 仍应清除第 5/6 行旧数据
    fake.setCells('sht_test_1', 'sid2', 5, 1, [['r5a', 'r5b', 'r5c']])
    fake.setCells('sht_test_1', 'sid2', 6, 1, [['r6a', 'r6b', 'r6c']])
    fake.clearRequests()
    const third = await runNode(
      admin,
      {
        typeCode: 'feishu.sheets',
        config: {
          spreadsheet_token: 'sht_test_1', sheet_name: 'Trim', op: 'replace',
          start_row: 2, last_col: 'C', end_row: 4, values: [['newrow']], skip_if_same: true,
        },
      },
      'real',
    )
    expect(third.run.status, `last_col + end_row=4 应成功：${JSON.stringify(third.run)} ${third.errorText}`).toBe('success')
    expect(third.node.output).toEqual({ changed: true, rows_written: 1, rowcount: 1, range: 'A2:C2', sheet_id: 'sid2' })
    const readThird = fake.toolCalls.find((c) => c.tool === 'get_cell_ranges')
    expect(readThird!.input.ranges, 'last_col 模式应忽略 end_row 扫描到 row_count=6').toEqual(['A2:C6'])
    const clearThird = fake.toolCalls.find((c) => c.tool === 'clear_cell_range')
    expect(clearThird, '应清除写入区下方直到第 6 行的多余旧数据').toBeTruthy()
    expect(clearThird!.input).toMatchObject({
      clear_type: 'contents', excel_id: 'sht_test_1', sheet_name: 'Trim', range: 'A3:C6',
    })
    expect(fake.getCell('sht_test_1', 'sid2', 5, 1), '第 5 行旧数据应被清除（即使 end_row=4）').toBeUndefined()
    expect(fake.getCell('sht_test_1', 'sid2', 6, 1), '第 6 行旧数据应被清除（即使 end_row=4）').toBeUndefined()
    expect(fake.getCell('sht_test_1', 'sid2', 2, 1)).toBe('newrow')
  })

  it('sync_filter_range=true：写入成功后更新已有筛选范围（保留原起点/其它属性）；无筛选则跳过', async () => {
    fake.clearRequests()
    const r = await runNode(
      admin,
      {
        typeCode: 'feishu.sheets',
        config: {
          spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'replace', start_row: 2, last_col: 'B',
          values: [['s1', 's2'], ['s3', 's4'], ['s5', 's6']], skip_if_same: false, sync_filter_range: true,
        },
      },
      'real',
    )
    expect(r.run.status, `sync_filter_range replace 应成功：${JSON.stringify(r.run)} ${r.errorText}`).toBe('success')
    expect(r.node.output).toMatchObject({ changed: true, rows_written: 3, rowcount: 3, range: 'A2:B4', sheet_id: 'sid1' })
    expect(fake.toolCalls.some((c) => c.tool === 'get_filter_objects'), '应读取现有筛选').toBe(true)
    const manage = fake.toolCalls.find((c) => c.tool === 'manage_filter_object')
    expect(manage, '应更新筛选对象').toBeTruthy()
    const seedRules = [{ field: 'status', condition: 'contains', value: ['on'] }]
    expect(manage!.input).toMatchObject({
      excel_id: 'sht_test_1',
      sheet_id: 'sid1',
      operation: 'update',
      filter_id: 'sid1', // sheet 级筛选：filter_id == sheet_id
      properties: { range: 'A1:B4', rules: seedRules },
    })
    const filter = fake.getFilter('sht_test_1', 'sid1')
    expect(filter?.properties?.range).toBe('A1:B4')
    expect(filter?.properties?.rules).toEqual(seedRules)
    expect((filter?.details as any)?.rules).toEqual(seedRules)

    // Trim 没有筛选 → 不调用 manage_filter_object
    fake.clearRequests()
    const r2 = await runNode(
      admin,
      {
        typeCode: 'feishu.sheets',
        config: {
          spreadsheet_token: 'sht_test_1', sheet_name: 'Trim', op: 'replace', start_row: 1, last_col: 'B',
          values: [['k1', 'k2']], skip_if_same: false, sync_filter_range: true,
        },
      },
      'real',
    )
    expect(r2.run.status, JSON.stringify(r2.run)).toBe('success')
    expect(fake.toolCalls.some((c) => c.tool === 'get_filter_objects')).toBe(true)
    expect(fake.toolCalls.some((c) => c.tool === 'manage_filter_object'), '无筛选时不应更新筛选').toBe(false)
  })

  it('clear 真实：显式 range 优先；自动范围用 last_col 与行数；调用 clear_cell_range(clear_type=contents)', async () => {
    // clear 缺 range 且缺 last_col：校验允许，但真实执行必须失败并说明需要 last_col
    fake.clearRequests()
    const noRange = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'clear' } },
      'real',
    )
    expect(noRange.run.status, `clear 缺少 last_col/range 应失败：${JSON.stringify(noRange.run)}`).toBe('failed')
    expect(noRange.errorText).toContain('last_col')
    expect(fake.toolCalls.some((c) => c.tool === 'clear_cell_range'), '缺少范围时不应清除任何单元格').toBe(false)

    // 对照单元格：C2 不在清除范围应保留
    fake.setCells('sht_test_1', 'sid1', 2, 3, [['keep-c2']])
    fake.clearRequests()
    const explicit = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'clear', range: 'A2:B3', last_col: 'D' } },
      'real',
    )
    expect(explicit.run.status, `clear 应成功：${JSON.stringify(explicit.run)} ${explicit.errorText}`).toBe('success')
    expect(explicit.node.output).toEqual({ cleared_range: 'A2:B3', sheet_id: 'sid1' })
    const clear1 = fake.toolCalls.find((c) => c.tool === 'clear_cell_range')
    expect(clear1!.input).toMatchObject({ excel_id: 'sht_test_1', sheet_name: 'Data', range: 'A2:B3', clear_type: 'contents' })
    expect(fake.getCell('sht_test_1', 'sid1', 2, 1), 'A2 应被清除').toBeUndefined()
    expect(fake.getCell('sht_test_1', 'sid1', 2, 2), 'B2 应被清除').toBeUndefined()
    expect(fake.getCell('sht_test_1', 'sid1', 2, 3), 'C2 不在清除范围应保留').toBe('keep-c2')

    fake.clearRequests()
    const auto = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Trim', op: 'clear', start_row: 1, last_col: 'B', end_row: 0 } },
      'real',
    )
    expect(auto.run.status, JSON.stringify(auto.run)).toBe('success')
    expect(auto.node.output).toEqual({ cleared_range: 'A1:B6', sheet_id: 'sid2' })
    const clear2 = fake.toolCalls.find((c) => c.tool === 'clear_cell_range')
    expect(clear2!.input).toMatchObject({ excel_id: 'sht_test_1', sheet_name: 'Trim', range: 'A1:B6', clear_type: 'contents' })
    expect(fake.getCell('sht_test_1', 'sid2', 1, 1)).toBeUndefined()

    // 错误映射：clear 时飞书返回 HTTP 200 code!=0
    fake.failNext({
      pathIncludes: '/tools/invoke_write',
      status: 200,
      body: { code: 40011, msg: 'range locked', log_id: 'log_clear_err' },
    })
    const err = await runNode(
      admin,
      { typeCode: 'feishu.sheets', config: { spreadsheet_token: 'sht_test_1', sheet_name: 'Data', op: 'clear', range: 'A1:A1' } },
      'real',
    )
    expect(err.run.status).toBe('failed')
    expect(err.errorText).toContain('飞书 API 清除单元格 失败')
    expect(err.errorText).toContain('code=40011')
    expect(err.errorText).toContain('range locked')
    expect(err.errorText).toContain('log_id=log_clear_err')
    expectNoSecretOrToken(err.errorText)
  })
})

describe('feishu.bitable_read 校验、分页与输出', () => {
  it('validate：必填 app_token/table_id；max_records 1..100000；output_key 非空；字段类型', async () => {
    const jobCode = uniqueCode('feishu-bitable-validate')
    expect((await admin.post('/api/jobs', { code: jobCode, name: 'bitable validate' })).status).toBe(201)
    const invalid: { name: string; config: Record<string, unknown> }[] = [
      { name: '缺 app_token', config: { table_id: 'tbl_x' } },
      { name: '缺 table_id', config: { app_token: 'app_x' } },
      { name: 'max_records=0', config: { app_token: 'app_x', table_id: 'tbl_x', max_records: 0 } },
      { name: 'max_records=100001', config: { app_token: 'app_x', table_id: 'tbl_x', max_records: 100001 } },
      { name: 'max_records 非整数', config: { app_token: 'app_x', table_id: 'tbl_x', max_records: 1.5 } },
      { name: 'output_key 为空', config: { app_token: 'app_x', table_id: 'tbl_x', output_key: '' } },
      { name: 'field_names 含非字符串', config: { app_token: 'app_x', table_id: 'tbl_x', field_names: ['a', 1] } },
      { name: 'filter_formula 非字符串', config: { app_token: 'app_x', table_id: 'tbl_x', filter_formula: 123 } },
      { name: 'filter_conditions 非数组', config: { app_token: 'app_x', table_id: 'tbl_x', filter_conditions: 'x' } },
      { name: 'filter_conjunction 非法', config: { app_token: 'app_x', table_id: 'tbl_x', filter_conjunction: 'xor' } },
      { name: '结构化条件与公式互斥', config: { app_token: 'app_x', table_id: 'tbl_x', filter_formula: 'CurrentValue.[name]="a"', filter_conditions: [{ field_name: 'name', operator: 'is', value: ['a'] }] } },
      { name: '结构化条件 operator 非法', config: { app_token: 'app_x', table_id: 'tbl_x', filter_conditions: [{ field_name: 'name', operator: 'eq', value: ['a'] }] } },
    ]
    for (const c of invalid) {
      const res = await validateNode(admin, jobCode, { typeCode: 'feishu.bitable_read', config: c.config })
      expect(res.status, `${c.name} validate：${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `${c.name} 应校验失败：${res.text}`).toBe(false)
    }
    for (const config of [
      { app_token: 'app_x', table_id: 'tbl_x' },
      { app_token: 'app_x', table_id: 'tbl_x', field_names: ['name'], filter_formula: 'CurrentValue.[name]="a"', max_records: 100000, output_key: 'rows' },
      { app_token: 'app_x', table_id: 'tbl_x', filter_conditions: [{ field_name: 'name', operator: 'is', value: ['a'] }], filter_conjunction: 'or' },
    ]) {
      const res = await validateNode(admin, jobCode, { typeCode: 'feishu.bitable_read', config })
      expect(res.status, describeResponse(res)).toBe(200)
      expect(res.body.ok, `合法配置应通过校验：${res.text}`).toBe(true)
    }
  })

  it('test 通道读取（sideEffects=false）：field_names/filter body、max_records=3 时 page_size 3→1、输出键按 output_key 命名', async () => {
    fake.clearRequests()
    const r = await runNode(
      admin,
      {
        typeCode: 'feishu.bitable_read',
        config: {
          app_token: 'app_test', table_id: 'tbl_test', field_names: ['name', 'status'],
          filter_formula: 'CurrentValue.[status]="on"', max_records: 3, output_key: 'items',
        },
      },
      'test',
    )
    expect(r.run.status, `bitable 读取应成功：${JSON.stringify(r.run)} ${r.errorText}`).toBe('success')
    const out = r.node.output
    expect(out.items).toEqual([
      { record_id: 'rec1', fields: { name: 'a', status: 'on' } },
      { record_id: 'rec2', fields: { name: 'b', status: 'off' } },
      { record_id: 'rec3', fields: { name: 'c', status: 'on' } },
    ])
    expect(out.record_count).toBe(3)
    expect(out.items_count).toBe(3)
    expect(out.rows_affected).toBe(3)
    expect(out).not.toHaveProperty('records')

    const bitableReqs = fake.requests.filter((q) => q.path === '/open-apis/bitable/v1/apps/app_test/tables/tbl_test/records/search')
    expect(bitableReqs, '应分页请求 2 次（每页最多 2 条）').toHaveLength(2)
    expect(bitableReqs[0]!.method).toBe('POST')
    expect(bitableReqs[0]!.query).toEqual({ page_size: '3' })
    expect(bitableReqs[0]!.body).toEqual({
      field_names: ['name', 'status'],
      filter: { conjunction: 'and', conditions: [{ field_name: 'status', operator: 'is', value: ['on'] }] },
    })
    expect(bitableReqs[1]!.query).toEqual({ page_size: '1', page_token: 'tok_2' })
    for (const q of bitableReqs) {
      expect(q.headers.authorization).toBe(`Bearer ${fake.issuedTokens[0]}`)
    }
  })

  it('test 通道读取：结构化 filter_conditions + filter_conjunction 发送官方 filter.conditions', async () => {
    fake.clearRequests()
    const r = await runNode(
      admin,
      {
        typeCode: 'feishu.bitable_read',
        config: {
          app_token: 'app_test', table_id: 'tbl_test', max_records: 2,
          filter_conditions: [{ field_name: 'status', operator: 'is', value: ['on'] }],
          filter_conjunction: 'or',
        },
      },
      'test',
    )
    expect(r.run.status, `结构化筛选读取应成功：${JSON.stringify(r.run)} ${r.errorText}`).toBe('success')
    const reqs = fake.requests.filter((q) => q.path === '/open-apis/bitable/v1/apps/app_test/tables/tbl_test/records/search')
    expect(reqs.length).toBeGreaterThanOrEqual(1)
    expect(reqs[0]!.body).toEqual({
      filter: { conjunction: 'or', conditions: [{ field_name: 'status', operator: 'is', value: ['on'] }] },
    })
    expect(reqs[0]!.query).toEqual({ page_size: '2' })
  })

  it('默认配置：无 field_names/filter 时 body 为空对象、page_size=500 翻页直至 has_more=false，输出默认 records 计数键', async () => {
    fake.clearRequests()
    const r = await runNode(admin, { typeCode: 'feishu.bitable_read', config: { app_token: 'app_test', table_id: 'tbl_test' } }, 'test')
    expect(r.run.status, JSON.stringify(r.run)).toBe('success')
    const out = r.node.output
    expect(out.records.map((x: any) => x.record_id)).toEqual(['rec1', 'rec2', 'rec3', 'rec4', 'rec5'])
    expect(out.records[0]).toEqual({ record_id: 'rec1', fields: { name: 'a', status: 'on' } })
    expect(out.record_count).toBe(5)
    expect(out.records_count).toBe(5)
    expect(out.rows_affected).toBe(5)

    const reqs = fake.requests.filter((q) => q.path.endsWith('/records/search'))
    expect(reqs).toHaveLength(3)
    expect(reqs.map((q) => q.query)).toEqual([{ page_size: '500' }, { page_size: '500', page_token: 'tok_2' }, { page_size: '500', page_token: 'tok_4' }])
    for (const q of reqs) {
      expect(q.body, '空配置 body 应为 {}（不传 field_names/filter）').toEqual({})
    }
  })

  it('重复 page_token 终止循环（不死循环）：has_more=true 且 page_token 与上次相同 → 停止并返回已读记录', async () => {
    fake.clearRequests()
    const r = await runNode(
      admin,
      { typeCode: 'feishu.bitable_read', config: { app_token: 'app_loop', table_id: 'tbl_loop', max_records: 10 } },
      'test',
    )
    expect(r.run.status, `重复 token 场景应正常结束：${JSON.stringify(r.run)} ${r.errorText}`).toBe('success')
    const reqs = fake.requests.filter((q) => q.path.includes('/apps/app_loop/tables/tbl_loop/records/search'))
    expect(reqs, '重复 page_token 应终止：共 2 次请求（首页 + 同 token 页）').toHaveLength(2)
    expect(r.node.output.record_count).toBe(4)
    expect(r.node.output.records.map((x: any) => x.record_id)).toEqual(['rec1', 'rec2', 'rec3', 'rec4'])
  })

  it('API 错误映射：HTTP 200 code!=0 → 失败，错误含 读取多维表格/code/msg/log_id，不泄露 secret/token', async () => {
    fake.failNext({
      pathIncludes: '/records/search',
      status: 200,
      body: { code: 91403, msg: 'permission denied', log_id: 'log_bitable_err' },
    })
    const r = await runNode(
      admin,
      { typeCode: 'feishu.bitable_read', config: { app_token: 'app_test', table_id: 'tbl_test' } },
      'test',
    )
    expect(r.run.status).toBe('failed')
    expect(r.errorText).toContain('飞书 API 读取多维表格 失败')
    expect(r.errorText).toContain('code=91403')
    expect(r.errorText).toContain('permission denied')
    expect(r.errorText).toContain('log_id=log_bitable_err')
    expectNoSecretOrToken(r.errorText)
  })
})

describe('feishu.bitable_write 校验与测试通道预览', () => {
  it('validate 拒绝空 rows 与非对象行；测试通道只预览不读取/写入多维表格', async () => {
    const jobCode = uniqueCode('feishu-bw-validate')
    expect((await admin.post('/api/jobs', { code: jobCode, name: 'bitable write validate' })).status).toBe(201)
    const invalid: { name: string; config: Record<string, unknown> }[] = [
      { name: '缺 rows', config: { app_token: 'app_x', table_id: 'tbl_x' } },
      { name: 'rows 为空字符串', config: { rows: '', app_token: 'app_x', table_id: 'tbl_x' } },
      { name: 'rows 为空白字符串', config: { rows: '   ', app_token: 'app_x', table_id: 'tbl_x' } },
      { name: 'rows 行不是对象', config: { rows: ['x'], app_token: 'app_x', table_id: 'tbl_x' } },
      { name: 'full 模式 rows 空数组', config: { rows: [], app_token: 'app_x', table_id: 'tbl_x' } },
      { name: 'full 模式 rows JSON 空数组', config: { rows: '[]', app_token: 'app_x', table_id: 'tbl_x' } },
      { name: 'allow_empty 非布尔', config: { rows: [], allow_empty: 'yes', app_token: 'app_x', table_id: 'tbl_x' } },
      { name: '缺 app_token', config: { rows: [{ name: 'a' }], table_id: 'tbl_x' } },
      { name: '缺 table_id', config: { rows: [{ name: 'a' }], app_token: 'app_x' } },
      { name: 'incremental 缺 update_keys', config: { rows: [{ name: 'a' }], app_token: 'app_x', table_id: 'tbl_x', write_mode: 'incremental' } },
      { name: '非法时区', config: { rows: [{ name: 'a' }], app_token: 'app_x', table_id: 'tbl_x', timezone: 'Mars/Olympus' } },
    ]
    for (const c of invalid) {
      const res = await validateNode(admin, jobCode, { typeCode: 'feishu.bitable_write', config: c.config })
      expect(res.status, `${c.name} validate：${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `${c.name} 应校验失败：${res.text}`).toBe(false)
      expect((res.body.issues ?? []).some((i: any) => i.level === 'error'), `${c.name} 应有 error issue：${res.text}`).toBe(true)
    }
    const valid = await validateNode(admin, jobCode, {
      typeCode: 'feishu.bitable_write',
      config: { rows: [{ name: 'a' }], app_token: 'app_x', table_id: 'tbl_x', expect_rows: 1 },
    })
    expect(valid.status, describeResponse(valid)).toBe(200)
    expect(valid.body.ok, `合法配置应通过校验：${valid.text}`).toBe(true)
    for (const config of [
      { rows: [], allow_empty: true, app_token: 'app_x', table_id: 'tbl_x' },
      { rows: [], expect_rows: 0, app_token: 'app_x', table_id: 'tbl_x' },
    ]) {
      const res = await validateNode(admin, jobCode, { typeCode: 'feishu.bitable_write', config })
      expect(res.status, describeResponse(res)).toBe(200)
      expect(res.body.ok, `显式允许清空的配置应通过校验：${res.text}`).toBe(true)
    }

    // 测试运行：rows 模板引用上游 rows；测试通道只做本地预览，不发出任何网络请求
    fake.clearRequests()
    const previewDraft = makeDraft({
      graph: {
        nodes: [
          { nodeKey: 'seed', typeCode: 'general.noop', title: 'seed', config: { message: 'seed', output: { rows: [{ name: 'a' }] } } },
          {
            nodeKey: 'write',
            typeCode: 'feishu.bitable_write',
            title: 'write',
            config: { rows: '${seed.data.rows}', app_token: 'app_test', table_id: 'tbl_test', preview_limit: 1 },
          },
        ],
        edges: [{ fromNodeKey: 'seed', toNodeKey: 'write' }],
        hooks: [],
      },
    })
    const previewJob = uniqueCode('feishu-bw-preview')
    expect((await admin.post('/api/jobs', { code: previewJob, name: 'bitable write preview' })).status).toBe(201)
    expect((await admin.put(`/api/jobs/${previewJob}`, previewDraft)).status).toBe(200)
    const run = await runAndWait(admin, previewJob, 'test')
    expect(run.status, `bitable_write 测试预览应成功：${JSON.stringify(run)}`).toBe('success')
    const writeOut = run.nodes.find((n: any) => n.nodeKey === 'write')?.output
    expect(writeOut).toMatchObject({ skipped: true, rows: 1, write_mode: 'full', app_token: 'app_test', table_id: 'tbl_test' })
    expect(writeOut.sample).toEqual([{ name: 'a' }])
    expect(fake.requests.filter((q) => q.path.includes('/bitable/')), '测试通道预览不得请求多维表格').toHaveLength(0)
  })
})
