# @epscheduler/plugin-feishu

[English](README.md) | 简体中文

EPScheduler 的通用飞书节点插件。注入 `nodes` 服务，在 `apply(ctx)` 中通过 `ctx.effect(() => ctx.nodes.register(definition))` 注册 4 个节点；卸载插件 fiber 时全部注销。使用 TypeScript 面向 Node.js 24 编写，直接使用内置 `fetch` 调用飞书开放平台接口，零运行时依赖，不依赖任何第三方飞书 SDK、Python 运行时或外部 checkout。

- 包名：`@epscheduler/plugin-feishu`，版本 `1.2.2`，许可证 MIT
- 清单：`engines.epscheduler: ">=1.0.0 <2"`、`epscheduler.apiVersion: 1`、`permissions: ["network","host-environment"]`（仅安装披露标签，不是沙箱）
- 静态节点目录（与运行时注册完全一致）：

| code | displayName | sideEffects | outputs |
|---|---|---|---|
| `feishu.message` | 发送飞书消息 | true | `message_id`, `msg_type`, `chat_id` |
| `feishu.sheets` | 飞书电子表格 | true | 按 `op` 不同（见下文） |
| `feishu.bitable_read` | 读取飞书多维表格 | false | `[output_key]`, `record_count`, `[output_key]_count`, `rows_affected`；table 模式另含 `columns`, `rowcount` |
| `feishu.bitable_write` | 写入飞书多维表格 | true | `written_count`, `deleted_count`, `rows_affected`, `table_id`, `app_token`, `write_mode` |

每个节点定义都带 `plugin: { name: "@epscheduler/plugin-feishu", version: "1.2.2" }`；每个 `configSchema` 顶层均为 `type: "object"` 且 `additionalProperties: false`。节点配置中不含 `lark_app` 或任何凭据字段。

## 独立仓库的依赖、构建与测试

本仓库只保存飞书插件源码；`dist/`、`node_modules/`、报告与 tarball 等产物被 `.gitignore` 忽略，不提交入库。需要 Node.js 24+、pnpm 11+，以及位于 `../EPScheduler_v1` 的主仓库 sibling checkout。在本目录运行 `pnpm install` 只安装公开的开发依赖（`cordis`、`typescript`、`vitest`、`@types/node`）；插件本身零运行时依赖。

依赖解析复用 sibling 主仓库，不复制其代码：

- TypeScript 通过 `tsconfig.json` 的 `paths` 把 `@epscheduler/sdk` 的 type-only 导入指向 `../EPScheduler_v1/packages/sdk/dist/index.d.ts`。
- Vitest 把 `@epscheduler/plugin-tooling` 别名到 `../EPScheduler_v1/packages/plugin-tooling/src/index.ts`，供契约测试助手使用。
- 运行 build/typecheck/单元测试前先构建 sibling 前置：在 `../EPScheduler_v1` 执行 `pnpm build`（至少需构建其中的 `packages/sdk` 与 `packages/plugin-tooling`）。
- 打包需要 sibling `plugin-tooling` 的构建产物（`dist/cli.js`）。

```bash
pnpm install
pnpm typecheck
pnpm test          # 单元测试；未设置 EPS_FEISHU_LIVE_TEST=1 时跳过 live 测试
pnpm build

# 打包离线 bundle（发布目录：eps-plugins.json + tarball）
node ../EPScheduler_v1/packages/plugin-tooling/dist/cli.js pack --repo . --out /tmp/eps-feishu-release --release 1.2.2 --clean
node ../EPScheduler_v1/packages/plugin-tooling/dist/cli.js index /tmp/eps-feishu-release
```

生成的 `/tmp/eps-feishu-release/` 目录包含 `eps-plugins.json` 与 `epscheduler-plugin-feishu-1.2.2.tgz`，可通过离线 bundle 流程安装。打包会从本仓库 git HEAD 读取 `commit`，发布前请先提交改动。

### 集成测试（可选，需要 sibling 服务端已构建）

`tests/integration/plugin-feishu.test.ts` 是从主仓库迁入的黑盒集成测试。它使用 `tests/helpers/fake-feishu.ts`（本地假飞书开放平台），通过 sibling `plugin-tooling` CLI 打包本仓库，把离线 bundle 安装到隔离的 `EPScheduler_v1` 服务实例，再通过 HTTP 验证节点。它要求 sibling 仓库位于 `../EPScheduler_v1` 且已构建（包含 `apps/server/dist/index.js` 与 `packages/plugin-tooling/dist/cli.js`），并直接从 `../EPScheduler_v1/tests/helpers/` 导入 `client`、`fixtures`、`harness` 测试助手；不访问真实飞书接口，也不需要真实凭据。

```bash
pnpm test:integration
```

## 真实飞书 API 契约测试（env-gated）

`tests/live.test.ts` 会针对一个临时多维表格调用真实飞书开放平台接口。该文件**默认跳过**，只有设置 `EPS_FEISHU_LIVE_TEST=1` 才会运行，普通 `pnpm test` / `vitest run` 不会联网。不要把凭据写入仓库。

```bash
EPS_FEISHU_LIVE_TEST=1 \
EPS_FEISHU_APP_ID="<租户应用 id>" \
EPS_FEISHU_APP_SECRET="<租户应用 secret>" \
pnpm test:live

# 等价地直接调用二进制（从本仓库根目录执行）
EPS_FEISHU_LIVE_TEST=1 EPS_FEISHU_APP_ID=... EPS_FEISHU_APP_SECRET=... \
  ./node_modules/.bin/vitest run tests/live.test.ts
```

- **所需应用权限（tenant_access_token）**：`bitable:app`（创建临时多维表格/数据表、读写记录、读取多维表格元数据）与 `space:document:delete`（清理时调用云空间 `DELETE /open-apis/drive/v1/files/:file_token?type=bitable`）；同一应用还需开通 `space:document:retrieve` 以便读取云空间文件元数据。运行真实测试时不要设置 `EPS_FEISHU_BASE_URL`（默认 `https://open.feishu.cn`），也不要指向假服务。可选 `EPS_FEISHU_LIVE_VERBOSE=1` 输出进度日志。
- **覆盖场景**：模板行（rows 为 JSON 字符串）写入、full 模式 1200 行（按 500 条分片）写入与读回 1200 行、full 模式替换为 650 行（删除 1200 行）、增量更新 2 行 + 新增 1 行（`update_keys`）、`output_format=table`、把 table 输出中的读回值（富文本/多选/URL/日期/复选框等）原样回写、`filter_conditions` 与兼容的 `filter_formula`、full 模式空 rows 默认拒绝且数据不变、非法日期拒绝、`allow_empty=true` 清空到 0 行。
- **安全说明**：测试只创建一个唯一命名的临时 Base（`EPScheduler-LiveTest-<时间戳>-<随机串>`），从创建响应中捕获 `app_token`，所有数据都写入该 Base 自己的数据表。清理在 `finally` 中执行：先读取 Base 元数据并核对名称一致才允许删除，再用捕获的 `app_token` 调 Drive DELETE（只删这一个 token，不列目录/不搜索/不批量删除），最后确认该 Base 已无法访问——GET bitable app 返回 HTTP 404、HTTP 200 且 code `1002`/msg “has been deleted”、带已删除字样的消息，或 not-found 错误码 `1254040`/`1254003`/`1061003`/`1061007`/`91402` 均视为已删除；其他错误仍判测试失败。若清理失败，错误会带上临时 Base 名称/app_token，便于只手工删除该 Base。凭据只从环境变量读取，不写入日志或夹具。

## 环境变量

凭据在执行时从服务器进程环境变量读取，绝不写入作业/节点配置、日志或输出：

| 变量 | 必填 | 说明 |
|---|---|---|
| `EPS_FEISHU_APP_ID` | 是 | 飞书自建应用 App ID |
| `EPS_FEISHU_APP_SECRET` | 是 | 飞书自建应用 App Secret |
| `EPS_FEISHU_BASE_URL` | 否 | 开放平台基地址，默认 `https://open.feishu.cn` |

- 缺少 `EPS_FEISHU_APP_ID` 或 `EPS_FEISHU_APP_SECRET` 时执行会报清晰的「缺少飞书应用凭据」错误。
- `tenant_access_token` 通过 `POST /open-apis/auth/v3/tenant_access_token/internal` 获取，进程内按应用缓存（`baseUrl` + App ID + secret 哈希）；有效期提前 60 秒刷新，最小 1 秒。导出 `clearTokenCache()` 供测试使用。
- 所有 HTTP 请求使用内置 `fetch`，30 秒超时，支持 `ctx.signal` 取消，非 2xx 响应与响应 `code != 0` 都会报错。错误信息包含 API 名、HTTP 状态（如适用）、`code`、`msg` 与 `log_id`，不包含 app secret 或 access token。
- 安全重试：HTTP 429 遵守 `Retry-After` 且最多重试 2 次（POST 也重试，因为限流在请求执行前拒绝）；HTTP 401 或响应 `code=99991663` 会失效缓存 token、重新获取 token 后重试 1 次（POST 同样适用）；5xx/408/超时/网络失败最多重试 2 次，且只针对幂等请求——`GET`、只读的 `records/search` POST 与表格 AI `invoke_read`——以及 token 获取；非幂等 POST（`batch_create`、`batch_delete`、发消息、表格写入）不会因这些瞬时错误自动重试。共享的 inflight token 请求使用独立超时，各调用方用自己的 signal 等待，一个调用方取消不会取消其他调用方。
- 不需要 `general` 或其他插件。

## 节点

### feishu.message（发送飞书消息）

向指定飞书群聊（按 `chat_id`）发送文本消息或交互卡片。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `chat_id` | string（必填） | — | 群聊 `chat_id`（`oc_...`） |
| `msg_type` | `text` / `interactive` | `text` | 消息类型 |
| `text` | string | `""` | `text` 消息的文本内容，不能为空白 |
| `card` | 对象 / JSON 字符串 | — | `interactive` 消息的交互卡片，不能为空；字符串必须可解析为 JSON 对象 |
| `test_mode` | `skip` / `send` | `skip` | 测试通道行为 |

- 输出：`{ message_id, msg_type, chat_id }`；`message_id` 来自 `data.message_id`。
- 请求：`POST /open-apis/im/v1/messages?receive_id_type=chat_id`，body 为 `{ receive_id, msg_type, content }`；`content` 为 JSON 字符串（文本为 `{"text":"..."}`，交互卡片为卡片 JSON 字符串）。
- 模板配置：`chat_id`、`text`、`card` 字符串可以包含 `${...}` 占位符。校验阶段，`card` 字符串只要包含 `${` 就跳过 JSON 解析校验；运行器插值后，执行时仍要求卡片为非空对象（或可解析为 JSON 对象的字符串），字面非法 JSON 仍会被拒绝。
- 测试通道：`test_mode=skip`（默认）不发起任何网络请求也不读取凭据，返回预览 `{ skipped: true, msg_type, content }`；`test_mode=send` 在测试通道真实发送并返回真实输出（`ok: false` 判节点失败）。
- 错误：凭据缺失、网络错误、超时、取消、非 2xx 响应与 `code != 0` 都会使节点失败。仅支持按群聊发送。

### feishu.sheets（飞书电子表格）

读写飞书电子表格。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `spreadsheet_token` | string（必填） | — | 电子表格 token |
| `sheet_name` | string | `""` | 工作表标题；除 `metainfo` 外必填 |
| `op` | `read` / `replace` / `clear` / `metainfo` | `read` | 操作 |
| `output_format` | `matrix` / `table` | `matrix` | `op=read`：`matrix` 返回二维数组；`table` 把首行作为表头（剔除尾部全空表头列），返回 `{ rows: 对象数组, columns, rowcount, sheet_id }` |
| `start_row` | number ≥ 1 | `1` | 自动范围的起始行 |
| `last_col` | string | `""` | 自动范围的最后一列字母（`A`、`F`、`AA`...） |
| `end_row` | number ≥ 0 | `0` | 自动范围的结束行；0 表示自动 |
| `range` | string | `""` | 显式 A1 范围（如 `A1:F10`，可带 `Sheet!` 前缀），优先级高于自动范围字段 |
| `values` | 数组或 JSON 字符串 | `[]` | `replace` 的数据：二维数组、对象数组配合 `columns`，或它们的 JSON 字符串 |
| `columns` | string[] | `[]` | 对象数组 `values` 的列顺序 |
| `skip_if_same` | boolean | `true` | `replace`：先比较旧区域，相同则跳过写入 |
| `sync_filter_range` | boolean | `false` | `replace`：写入成功后保留规则并把工作表筛选范围更新到本次写入的结束行列 |
| `min_rows` | number ≥ 0 | `0` | `replace`：数据行数下限（0 表示不限制） |
| `max_rows` | number ≥ 0 | `0` | `replace`：数据行数上限（0 表示不限制）；`min_rows` 不得大于 `max_rows` |

输出按 `op` 不同：

| op | outputs |
|---|---|
| `read` | `rows`, `rowcount`, `sheet_id` |
| `replace` | `changed`, `rows_written`, `rowcount`, `range`, `sheet_id` |
| `clear` | `cleared_range`, `sheet_id` |
| `metainfo` | `sheets`, `sheet_id`, `row_count`, `column_count` |

- **metainfo**：调用 `GET /open-apis/sheets/v2/spreadsheets/{spreadsheet_token}/metainfo`，将每张工作表归一化为 `{ sheet_id, title, row_count, column_count }`（由接口 `sheetId`/`title`/`rowCount`/`columnCount` 映射）。指定 `sheet_name` 时返回该表的 `sheet_id`/`row_count`/`column_count`（找不到则报错）；不指定时按旧行为取第一个工作表（无工作表时 `sheet_id=""`、行列数为 0）。
- **read**：先通过 metainfo 解析工作表，再调用表格 AI 网关 `POST /open-apis/sheet_ai/v2/spreadsheets/{spreadsheet_token}/tools/invoke_read`，body 为 `{ tool_name: "get_cell_ranges", input: JSON.stringify({ excel_id, sheet_name, ranges: [range], cell_limit: 1000000000, max_chars: 50000000 }) }`。解析 `data.output` JSON 的 `ranges[0].cells`，布尔值转 `"1"`/`"0"`、null/undefined 转 `""`（对象单元格 `{ value }` 会解包，空对象转 `""`；数字保持数字），去除尾部全空行后返回 `{ rows, rowcount, sheet_id }`（`matrix` 默认）。`output_format=table` 时首个剩余行作为表头：剔除尾部全空表头列，中间空白列名或重复列名报错，数据单元格按列名转为字符串；输出 `{ rows: 对象数组, columns, rowcount, sheet_id }`，`rowcount` 不含表头；空表返回 `{ rows: [], columns: [], rowcount: 0 }`。未显式指定 `range` 时自动范围为 `A{start_row}:{last_col}{end_row}`（`end_row=0` 用工作表 `row_count`，`last_col=""` 用工作表 `column_count`）。
- **replace**：通过 `tools/invoke_write` 的 `set_cell_range` 写入，input 为 `{ excel_id, sheet_name, range, cells }`，每个单元格为 `{"value": "字符串"}`、空单元格为 `{}`（不传原始二维数组，也不传 null）。`values` 处理：二维数组按行使用；对象数组必须配合 `columns`（按列顺序取值）；一维原始值数组作为单行；JSON 字符串先解析。所有单元格转字符串：null/undefined → `""`、字符串原样、布尔 → `"true"`/`"false"`、数字 → 字符串、对象/数组 → JSON 字符串；短行按最宽行补 `""`。`min_rows`/`max_rows` 大于 0 时违反会使节点失败。写入区域从 `range` 起点开始（数据必须能放进该范围）或从 `A{start_row}` 开始；使用 `last_col` 时按该列宽补空串。`skip_if_same`（默认开启）先读取旧区域并按字符串比较（忽略尾部空行）：相同则不写入，输出 `{ changed: false, rows_written: 0, rowcount, range, sheet_id }`（但 `sync_filter_range=true` 时仍会同步筛选范围）。使用 `last_col` 时，无论 `end_row` 都按工作表 `row_count` 扫描旧区；如果新数据行下方还有非空旧行，会先用 `clear_cell_range`（`{ clear_type: "contents", excel_id, sheet_name, range }`）清除多余旧行再写入。写入成功返回 `{ changed: true, rows_written: rowcount, rowcount, range, sheet_id }`。`sync_filter_range=true` 时通过 `get_filter_objects` 读取现有筛选（input `{ excel_id, sheet_id }`；`data.output` JSON 形如 `{ sheets: [{ sheet_id, filters: [{ filter_id, details: { rules } }] }] }`，同时兼容其他筛选形状），保留筛选对象的 sheet 归属，只选取当前工作表的筛选（优先 `filter_id == sheet_id`，其次同 `sheet_id`，找不到则跳过），再用 `manage_filter_object` 更新，input 为 `{ operation: "update", excel_id, sheet_id, filter_id, properties: { range, rules } }`。`rules` 原样保留；若 `details.rules`/`properties.rules`/`rules` 都取不到数组，则跳过更新而不是发送空规则。若原筛选带范围，则保留其起点并把终点更新到本次写入结束单元格。`skip_if_same` 命中跳过写入时也会执行同步。
- **clear**：显式 `range` 优先；否则必须提供 `last_col`，范围为 `A{start_row}:{last_col}{end_row}`（`end_row=0` 用工作表 `row_count`）。调用 `clear_cell_range`，input 为 `{ clear_type: "contents", excel_id, sheet_name, range }`，返回 `{ cleared_range, sheet_id }`。
- **测试通道**：`read` 与 `metainfo` 真实执行只读请求（需要凭据）并返回真实输出。`replace` 与 `clear` 只在本地生成预览：不发起网络请求、不读取凭据、不写入。输出包含 `skipped: true`、内层 `preview`（replace 为计划写入的行与范围；clear 为范围设置）以及旧字段（`replace`: `changed=false, rows_written=0, rowcount, range, sheet_id=""`；`clear`: `cleared_range, sheet_id=""`）。`clear` 预览中 `end_row=0` 的自动范围结束于 `start_row`；真实运行时使用工作表 `row_count`。
- **校验**：非 metainfo 操作必须提供 `sheet_name`；`min_rows` 不得大于 `max_rows`；`last_col` 必须是列字母；`range` 必须是合法 A1 范围；`values` 必须是数组或字符串；`columns` 必须是字符串数组。
- **限制**：仅按 `sheet_name` 定位工作表；每次读写为单个连续矩形区域；不处理合并单元格、公式计算与样式。

### feishu.bitable_read（读取飞书多维表格）

按条件分页读取飞书多维表格记录。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `app_token` | string（必填） | — | 多维表格 `app_token`（`bascn...`） |
| `table_id` | string（必填） | — | 数据表 `table_id`（`tbl...`） |
| `field_names` | string[] | `[]` | 只读取这些字段；为空表示全部字段 |
| `filter_conditions` | object[] | `[]` | 官方 `filter.conditions`：`[{ field_name, operator, value }]`；operator 支持 `is`/`isNot`/`contains`/`doesNotContain`/`isEmpty`/`isNotEmpty`/`isGreater`/`isGreaterEqual`/`isLess`/`isLessEqual`；`value` 归一化为 `string[]`（数字/布尔转字符串；`isEmpty`/`isNotEmpty` 归一化为 `[]`） |
| `filter_conjunction` | `and` / `or` | `and` | 连接 `filter_conditions` 的官方 `filter.conjunction` |
| `filter_formula` | string | `""` | 兼容旧版 `CurrentValue.[状态]="启用"` 公式，会解析为官方 `filter.conditions`（支持 `= == != <> > >= < <=`、`.contains("...")`、单一 `AND`/`OR`、`AND(...)`/`OR(...)`、字符串/数字/布尔/`TODAY()`/`YESTERDAY()`/`TOMORROW()`）；不能与非空 `filter_conditions` 同时使用；混用/嵌套 AND/OR 或无法解析时校验报错 |
| `max_records` | 整数 1–100000 | `5000` | 最多读取的记录数 |
| `output_key` | string | `records` | 记录数组的输出键名（table 模式默认 `rows`）；保留键 `record_count`、`rows_affected`（table 模式另含 `columns`、`rowcount`）会被拒绝 |
| `output_format` | `records` / `table` | `records` | `records`：原始 `{ record_id, fields }` 数组；`table`：`[output_key]` 为扁平 `fields` 对象数组，并输出列名并集 `columns` 与 `rowcount` |

- 输出：`{ [output_key]: records, record_count, [output_key]_count, rows_affected }`；`record_count`、`<output_key>_count`、`rows_affected` 都等于读取到的记录数。记录元素为 `{ record_id, fields }`，`fields` 为飞书返回的原始字段对象；v1 没有 `output_ref`，直接返回最多 `max_records` 条记录。`output_format=table` 时 `[output_key]` 为扁平 `fields` 对象数组、`columns` 为按首次出现顺序的字段名并集、`rowcount` 等于行数；这些行可直接传给 `feishu.bitable_write`。
- 请求：`POST /open-apis/bitable/v1/apps/{app_token}/tables/{table_id}/records/search`；query 包含 `page_size = min(500, max_records - alreadyRead)`，后续页带 `page_token`；body 在非空时包含 `field_names` 与 `filter: { conjunction: "and"|"or", conditions: [{ field_name, operator, value: string[] }] }`。**官方契约依据**：飞书[查询记录](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/bitable-v1/app-table-record/search)请求体与[记录筛选参数填写说明](https://open.feishu.cn/document/docs/bitable-v1/app-table-record/record-filter-guide)定义 `filter` 为 `conjunction` + `conditions[]`（元素为 `{field_name, operator, value}`）；旧公式语法不是 OpenAPI 条件字段，因此 `filter_formula` 会先解析成该结构，不再发送 `{formula}`。
- 分页：读取 `data.items`、`data.has_more`、`data.page_token`，循环直到达到 `max_records` 或无下一页（`has_more=false`、无 token、token 重复，或 `items` 为空页时即使 `has_more=true` 也停止）。
- 测试通道：纯读取节点（`sideEffects: false`），测试通道与真实通道都正常执行读取（需要凭据并访问网络），返回相同输出。
- **限制**：仅支持读取（不支持写入/更新）；筛选为单层 `conjunction + conditions`（未暴露官方 filter 的一层 `children` 嵌套）；公式/查找引用字段能否作为筛选条件取决于飞书接口限制；附件/公式字段值按原样返回。

### feishu.bitable_write（写入飞书多维表格）

把上游对象数组按目标表字段类型转换后写入飞书多维表格，支持全量刷新、增量替换与行数断言；测试通道只预览不写入。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `rows` | 模板字符串 / 对象数组 | —（必填） | 上游结果集模板（如 `${query.data.rows}`），解析后必须是对象数组 |
| `app_token` | string（必填） | — | 多维表格 `app_token` |
| `table_id` | string（必填） | — | 数据表 `table_id` |
| `write_mode` | `full` / `incremental` | `full` | `full` 全量替换旧记录；`incremental` 只替换 `update_keys` 命中的旧记录 |
| `update_keys` | string[] | `[]` | `incremental` 必填；字段必须存在、可写且转换后有值 |
| `sort_field` / `sort_desc` | string / boolean | `""` / `false` | 可选写入前排序；缺失/空值始终排在最后（降序也一样） |
| `expect_rows` / `min_rows` / `max_rows` | 整数 ≥ 0 | — | 行数断言；不符时在写入前拒绝 |
| `allow_empty` | boolean | `false` | 允许 full 模式 `rows=[]` 清空表；也可用 `expect_rows=0` 显式允许 |
| `preview_limit` | 整数 1–200 | `20` | 测试通道预览行数 |
| `timezone` | IANA 字符串 | `Asia/Shanghai`（或 `EPS_TIMEZONE`） | 无时区日期字符串转换使用的时区 |

- **输出**：`{ written_count, deleted_count, rows_affected, table_id, app_token, write_mode }`；`written_count` 为已创建条数，`deleted_count` 为已确认删除条数，`rows_affected` 等于 `written_count`。
- **校验/预检**：full 模式空 rows 默认拒绝（测试通道/本地预览同样拒绝），仅 `allow_empty=true` 或 `expect_rows=0` 允许；读取字段后预检 `update_keys` 必须存在且可写（只读/不支持类型拒绝）；每行转换后必须至少有一个可写字段；incremental 键转换后必须非空。所有检查都发生在任何创建/删除之前。
- **类型转换**：文本/单选/电话 → 字符串（兼容富文本段数组拼接）；数字 → 数值；多选 → 字符串数组；日期 → 毫秒时间戳（支持 `YYYY-MM-DD`、`YYYYMMDD`、`YYYYMMDDHHmmss`、带 `Z`/偏移的 ISO 8601；无法解析或日月顺序歧义的斜杠日期直接报错，不静默删列）；复选框 → 布尔；人员 → `[{id}]`；超链接 → `{text,link}`；附件 → `[{file_token}]`（兼容读回的附件对象）。未知列、只读字段与 null 值自动剔除。增量键按字段类型归一化（文本保留逗号并拼接富文本段；多选/附件排序；人员按 id 排序）。
- **写入/删除安全**：先读取现有记录；创建与删除按 500 条分批；先创建新记录再删旧记录。`batch_create` 响应必须每条都有合法 `record_id`，缺失或数量不符时报错且不删除旧记录。创建失败时用独立于取消信号的请求回滚已创建记录，回滚失败带残留 record_id 记录日志。`batch_delete` 逐条确认 `deleted=true` 并只按确认数计数；删除失败错误中报告已写入、已确认删除与未确认数量。
- **测试通道**：执行与真实通道一致的本地校验与排序，返回排序后的前 `preview_limit` 行及 `skipped: true`，不读取凭据、不发网络请求。

## 限制

- 需要 Node.js 24+（内置 `fetch`）；无运行时 npm 依赖。
- 仅实现上文列出的飞书 API；其他飞书资源（文档、日历、审批等）不在 v1 范围内。
- 飞书 access token 仅缓存在进程内存中；多实例部署时每个进程各自获取 token。

### 表格对象契约与写入安全

- `feishu.sheets` 的 `op=read` 支持 `output_format: matrix | table`：`matrix`（默认）返回二维数组（数字保持数字、布尔转 `"1"`/`"0"`、null 转 `""`）；`table` 把首行作为表头（剔除尾部全空表头列），返回 `{ rows: 对象数组, columns, rowcount, sheet_id }`。
- `feishu.bitable_read` 支持 `output_format: records | table`：`table` 返回扁平行对象 `[output_key]`、`columns` 与 `rowcount`，可直接作为 `feishu.bitable_write` 的 `rows`（写入转换兼容读回的富文本数组与附件对象）。
- `feishu.bitable_write` 支持 `timezone`（默认 `Asia/Shanghai`，也读取 `EPS_TIMEZONE`）转换日期；创建与删除均按 500 条分批；先写新记录、成功后再删旧记录；full 模式空 rows 默认拒绝（需 `allow_empty=true` 或 `expect_rows=0` 才清空）；创建失败用独立请求回滚已创建记录并记录回滚失败日志；校验 `batch_create`/`batch_delete` 响应并按确认数计数；拒绝只读/缺失/为空的增量键与转换后为空的脏行；日期解析失败直接报错而不静默删列。
