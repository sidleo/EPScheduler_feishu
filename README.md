# @epscheduler/plugin-feishu

English | [简体中文](README.zh-CN.md)

Generic Feishu nodes plugin for EPScheduler. It injects the `nodes` service and registers 4 nodes in `apply(ctx)` via `ctx.effect(() => ctx.nodes.register(definition))`; unloading the plugin fiber removes them all. It is written in TypeScript for Node.js 24, uses the built-in `fetch` directly against the Feishu OpenAPI, has zero runtime dependencies, and does not depend on any third-party Feishu SDK, Python runtime or external checkout.

- Package: `@epscheduler/plugin-feishu`, version `1.2.2`, license MIT
- Manifest: `engines.epscheduler: ">=1.0.0 <2"`, `epscheduler.apiVersion: 1`, `permissions: ["network","host-environment"]` (install disclosure labels only, not a sandbox)
- Static node catalog (identical to runtime registrations):

| code | displayName | sideEffects | outputs |
|---|---|---|---|
| `feishu.message` | 发送飞书消息 (Send Feishu message) | true | `message_id`, `msg_type`, `chat_id` |
| `feishu.sheets` | 飞书电子表格 (Feishu Sheets) | true | depends on `op` (see below) |
| `feishu.bitable_read` | 读取飞书多维表格 (Read Feishu Bitable) | false | `[output_key]`, `record_count`, `[output_key]_count`, `rows_affected`; table mode adds `columns`, `rowcount` |
| `feishu.bitable_write` | 写入飞书多维表格 (Write Feishu Bitable) | true | `written_count`, `deleted_count`, `rows_affected`, `table_id`, `app_token`, `write_mode` |

Every node definition carries `plugin: { name: "@epscheduler/plugin-feishu", version: "1.2.2" }`; every `configSchema` is a top-level `type: "object"` with `additionalProperties: false`. Node configurations contain no `lark_app` or credential fields.

## Standalone repository setup, build and test

This repository contains only the Feishu plugin source; installed artifacts such as `dist/`, `node_modules/`, reports and tarballs are gitignored and not committed. Node.js 24+, pnpm 11+ and a sibling checkout of the main EPScheduler repository at `../EPScheduler_v1` are required. `pnpm install` here installs only public dev dependencies (`cordis`, `typescript`, `vitest`, `@types/node`); the plugin itself has zero runtime dependencies.

Dependency resolution reuses the sibling checkout without copying its code:

- TypeScript resolves type-only imports from `@epscheduler/sdk` through `tsconfig.json` `paths` to `../EPScheduler_v1/packages/sdk/dist/index.d.ts`.
- Vitest aliases `@epscheduler/plugin-tooling` to `../EPScheduler_v1/packages/plugin-tooling/src/index.ts` for the contract-test helper.
- Build the sibling prerequisites before build/typecheck/unit tests by running `pnpm build` in `../EPScheduler_v1` (at minimum build its `packages/sdk` and `packages/plugin-tooling`).
- Packaging requires the sibling plugin-tooling build (`dist/cli.js`).

```bash
pnpm install
pnpm typecheck
pnpm test          # unit tests; live tests are skipped unless EPS_FEISHU_LIVE_TEST=1
pnpm build

# Pack an offline bundle (release directory: eps-plugins.json + tarball)
node ../EPScheduler_v1/packages/plugin-tooling/dist/cli.js pack --repo . --out /tmp/eps-feishu-release --release 1.2.2 --clean
node ../EPScheduler_v1/packages/plugin-tooling/dist/cli.js index /tmp/eps-feishu-release
```

The generated `/tmp/eps-feishu-release/` directory contains `eps-plugins.json` and `epscheduler-plugin-feishu-1.2.2.tgz`, which can be installed through the offline-bundle flow. Packing reads `commit` from this repository's git HEAD, so commit changes before building a release.

### Integration tests (optional, require sibling server build)

`tests/integration/plugin-feishu.test.ts` is a black-box integration suite migrated from the main repository. It uses `tests/helpers/fake-feishu.ts` (a local fake Feishu Open Platform), packs this repository with the sibling plugin-tooling CLI, installs the bundle into isolated `EPScheduler_v1` server instances and exercises the nodes over HTTP. It requires the sibling repository at `../EPScheduler_v1` to be built, including `apps/server/dist/index.js` and `packages/plugin-tooling/dist/cli.js`; the sibling test helpers (`client`, `fixtures`, `harness`) are imported from `../EPScheduler_v1/tests/helpers/`. It does not access the real Feishu API or require real credentials.

```bash
pnpm test:integration
```

## Live Feishu API contract tests (env-gated)

`tests/live.test.ts` exercises the real Feishu OpenAPI against a temporary Base. It is **skipped by default** and never runs as part of normal `pnpm test` / `vitest run` unless `EPS_FEISHU_LIVE_TEST=1` is set. Do not commit credentials.

```bash
EPS_FEISHU_LIVE_TEST=1 \
EPS_FEISHU_APP_ID="<tenant app id>" \
EPS_FEISHU_APP_SECRET="<tenant app secret>" \
pnpm test:live

# Equivalent direct binary invocation (from this repository root)
EPS_FEISHU_LIVE_TEST=1 EPS_FEISHU_APP_ID=... EPS_FEISHU_APP_SECRET=... \
  ./node_modules/.bin/vitest run tests/live.test.ts
```

- **Required app permissions (tenant_access_token)**: `bitable:app` (create the temporary Base/table, read/write records and read Bitable metadata) and `space:document:delete` (Drive `DELETE /open-apis/drive/v1/files/:file_token?type=bitable` for cleanup); `space:document:retrieve` is expected to be enabled on the same app for Drive metadata access. Leave `EPS_FEISHU_BASE_URL` unset (default `https://open.feishu.cn`) and do not point it at a fake server for live runs. Optional `EPS_FEISHU_LIVE_VERBOSE=1` prints progress lines.
- **What it covers**: writing template rows (JSON string rows), full-mode 1200-row write split into 500-record batches, read-back of 1200 rows, full replacement with 650 rows (deletes 1200), incremental update of 2 rows + insert 1 row (`update_keys`), `output_format=table`, feeding the table's raw read-back values (rich-text/multi-select/URL/date/checkbox) back into `feishu.bitable_write`, `filter_conditions` and legacy `filter_formula`, default rejection of full-mode empty rows with data unchanged, invalid-date rejection, and `allow_empty=true` clearing to zero records.
- **Safety**: the suite creates exactly one uniquely named temporary Base (`EPScheduler-LiveTest-<timestamp>-<random>`), captures its `app_token` from the create response, and stores all data in that Base's own table. Cleanup runs in `finally`: it first reads the Base metadata and refuses to delete unless the name matches, then calls Drive DELETE with only that captured `app_token` (no list/search/bulk deletion), and finally confirms the Base is no longer accessible — accepted as deleted when GET bitable app returns HTTP 404, HTTP 200 with code `1002` / message “has been deleted”, deletion-worded messages, or not-found codes `1254040`/`1254003`/`1061003`/`1061007`/`91402`; other errors still fail the test. If cleanup fails, the error includes the temporary name/app_token so only that Base can be removed manually. Credentials are read only from environment variables and are never logged or written to fixtures.

## Environment variables

Credentials are read from the server process environment at execution time; they are never stored in job/node configs, logs or outputs:

| Variable | Required | Description |
|---|---|---|
| `EPS_FEISHU_APP_ID` | yes | Feishu self-built app App ID |
| `EPS_FEISHU_APP_SECRET` | yes | Feishu self-built app App Secret |
| `EPS_FEISHU_BASE_URL` | no | OpenAPI base URL, default `https://open.feishu.cn` |

- If `EPS_FEISHU_APP_ID` or `EPS_FEISHU_APP_SECRET` is missing, execution fails with a clear "missing Feishu app credentials" error.
- `tenant_access_token` is fetched from `POST /open-apis/auth/v3/tenant_access_token/internal` and cached in-process per app (`baseUrl` + App ID + secret hash); it refreshes 60 seconds before expiry with a 1-second minimum TTL. `clearTokenCache()` is exported for tests.
- All HTTP requests use the built-in `fetch` with a 30-second timeout, cancellation via `ctx.signal`, non-2xx rejection and non-zero envelope `code` rejection. Error messages include API name, HTTP status (when applicable), `code`, `msg` and `log_id`, and never include the app secret or access token.
- Safe retries: HTTP 429 honors `Retry-After` and retries at most twice (also for POST, since rate limiting rejects the request before execution); HTTP 401 or envelope code `99991663` invalidates the cached token, fetches a fresh token and retries once (also for POST); 5xx/408/timeout/network failures are retried at most twice only for idempotent requests — `GET`, the read-only `records/search` POST and sheet AI `invoke_read` — plus token acquisition; non-idempotent POSTs (`batch_create`, `batch_delete`, message send, sheet writes) are never retried on those transient failures. The shared inflight token request has its own timeout and each caller waits with its own signal, so one caller cancelling does not cancel another.
- `general`/other plugins are not required.

## Nodes

### feishu.message

Sends a text message or an interactive card to a Feishu group chat (by `chat_id`).

| Field | Type | Default | Description |
|---|---|---|---|
| `chat_id` | string (required) | — | Group chat `chat_id` (`oc_...`) |
| `msg_type` | `text` / `interactive` | `text` | Message type |
| `text` | string | `""` | Text content for `text` messages; must not be blank |
| `card` | object / JSON string | — | Interactive card for `interactive` messages; must not be empty; strings must parse to a JSON object |
| `test_mode` | `skip` / `send` | `skip` | Test-channel behavior |

- Output: `{ message_id, msg_type, chat_id }`; `message_id` comes from `data.message_id`.
- Request: `POST /open-apis/im/v1/messages?receive_id_type=chat_id` with body `{ receive_id, msg_type, content }`; `content` is a JSON string (`{"text":"..."}` for text, the card JSON string for interactive).
- Template config: `chat_id`, `text` and `card` strings may contain `${...}` placeholders. During validation a `card` string containing `${` skips the JSON parse check; after the runner interpolates templates, execution still requires a non-blank card object (or a string parsing to a JSON object) and rejects literal invalid JSON.
- Test channel: `test_mode=skip` (default) never makes a network request and never reads credentials; it returns the preview `{ skipped: true, msg_type, content }`. `test_mode=send` really sends the message in the test channel and returns the real output (`ok: false` fails the node).
- Errors: missing credentials, network errors, timeout, cancellation, non-2xx responses and `code != 0` fail the node. Only group chat sending is supported.

### feishu.sheets

Reads and writes a Feishu spreadsheet.

| Field | Type | Default | Description |
|---|---|---|---|
| `spreadsheet_token` | string (required) | — | Spreadsheet token |
| `sheet_name` | string | `""` | Sheet title; required for every op except `metainfo` |
| `op` | `read` / `replace` / `clear` / `metainfo` | `read` | Operation |
| `output_format` | `matrix` / `table` | `matrix` | `op=read`: `matrix` returns a 2-D array; `table` treats the first row as headers (trailing empty header cells are trimmed) and returns `{ rows: object[], columns, rowcount, sheet_id }` |
| `start_row` | number ≥ 1 | `1` | Start row for auto ranges |
| `last_col` | string | `""` | Last column letter for auto ranges (`A`, `F`, `AA`...) |
| `end_row` | number ≥ 0 | `0` | End row for auto ranges; 0 means automatic |
| `range` | string | `""` | Explicit A1 range (e.g. `A1:F10`, optional `Sheet!` prefix); takes precedence over auto range fields |
| `values` | array or JSON string | `[]` | Data for `replace`: 2D array, object array with `columns`, or a JSON string encoding them |
| `columns` | string[] | `[]` | Column order for object-array `values` |
| `skip_if_same` | boolean | `true` | `replace`: compare with the old region first and skip identical writes |
| `sync_filter_range` | boolean | `false` | `replace`: after writing, update the sheet filter range (preserving rules) to the written end row/column |
| `min_rows` | number ≥ 0 | `0` | `replace`: minimum number of data rows (0 = no limit) |
| `max_rows` | number ≥ 0 | `0` | `replace`: maximum number of data rows (0 = no limit); `min_rows` must not exceed `max_rows` |

Outputs depend on `op`:

| op | outputs |
|---|---|
| `read` | `rows`, `rowcount`, `sheet_id` |
| `replace` | `changed`, `rows_written`, `rowcount`, `range`, `sheet_id` |
| `clear` | `cleared_range`, `sheet_id` |
| `metainfo` | `sheets`, `sheet_id`, `row_count`, `column_count` |

- **metainfo**: calls `GET /open-apis/sheets/v2/spreadsheets/{spreadsheet_token}/metainfo` and normalizes every sheet to `{ sheet_id, title, row_count, column_count }` (mapping the API's `sheetId`/`title`/`rowCount`/`columnCount` fields). When `sheet_name` is given, `sheet_id`/`row_count`/`column_count` come from that sheet (unknown sheet → error); when omitted, the old contract selects the first worksheet (an empty sheet list yields `sheet_id=""` and 0 counts).
- **read**: resolves the sheet via metainfo, then calls the sheet AI gateway `POST /open-apis/sheet_ai/v2/spreadsheets/{spreadsheet_token}/tools/invoke_read` with `{ tool_name: "get_cell_ranges", input: JSON.stringify({ excel_id, sheet_name, ranges: [range], cell_limit: 1000000000, max_chars: 50000000 }) }`. It parses `data.output` JSON → `ranges[0].cells`, converts booleans to `"1"`/`"0"` and null/undefined to `""` (object cells `{ value }` are unwrapped, empty objects become `""`; numbers stay numbers), trims trailing all-empty rows and returns `{ rows, rowcount, sheet_id }` (`matrix` default). With `output_format=table` the first remaining row is the header: trailing empty header cells are trimmed, blank middle header cells or duplicate names fail, data cells become strings under those column names, and the output is `{ rows: object[], columns, rowcount, sheet_id }` where `rowcount` excludes the header; an empty sheet returns `{ rows: [], columns: [], rowcount: 0 }`. With no explicit `range`, the auto range is `A{start_row}:{last_col}{end_row}` (`end_row=0` uses the sheet `row_count`, `last_col=""` uses the sheet `column_count`).
- **replace**: writes through `tools/invoke_write` using `set_cell_range` with `{ excel_id, sheet_name, range, cells }`, where every cell is `{"value": "string"}` and an empty cell is `{}` (never a raw 2D array or null). `values` handling: 2D arrays are used as rows; object arrays require `columns` (values taken in column order); a flat primitive array becomes a single row; a JSON string is parsed first. Every cell is converted to a string: null/undefined → `""`, string unchanged, boolean → `"true"`/`"false"`, number → string, object/array → JSON string. Rows shorter than the widest row are padded with `""`. `min_rows`/`max_rows` (when > 0) fail the node if violated. The write region starts at `range` (data must fit the range) or at `A{start_row}`; with `last_col` the rows are padded to that column width. `skip_if_same` (default true) reads the old region first and compares it as strings ignoring trailing empty rows: identical → no write, output `{ changed: false, rows_written: 0, rowcount, range, sheet_id }` (but `sync_filter_range=true` still syncs the filter). With `last_col`, the old region is always scanned to the sheet's `row_count` regardless of `end_row`; if the old data below the new rows has non-empty rows, the extra old rows are cleared first with `clear_cell_range` (`{ clear_type: "contents", excel_id, sheet_name, range }`), then the data is written. Successful writes return `{ changed: true, rows_written: rowcount, rowcount, range, sheet_id }`. `sync_filter_range=true` reads the existing filter via `get_filter_objects` (input `{ excel_id, sheet_id }`; output `data.output` JSON like `{ sheets: [{ sheet_id, filters: [{ filter_id, details: { rules } }] }] }`, also tolerating other filter shapes), keeps each filter's sheet ownership and only selects a filter belonging to the current sheet (`filter_id == sheet_id` first, then same `sheet_id`; if none, skip), and updates it with `manage_filter_object` input `{ operation: "update", excel_id, sheet_id, filter_id, properties: { range, rules } }`. The original `rules` are passed back unchanged; if rules cannot be found in `details.rules`/`properties.rules`/`rules`, the update is skipped instead of sending empty rules. If the existing filter exposes a range its start cell is kept and the end moves to the written end cell. Runs even when `skip_if_same` skipped the write.
- **clear**: explicit `range` wins; otherwise `last_col` is required and the range is `A{start_row}:{last_col}{end_row}` (`end_row=0` uses the sheet `row_count`). Calls `clear_cell_range` with `{ clear_type: "contents", excel_id, sheet_name, range }` and returns `{ cleared_range, sheet_id }`.
- **Test channel**: `read` and `metainfo` really execute read-only requests (credentials required) and return real outputs. `replace` and `clear` only produce local previews: no network requests, no credentials, no writes. The output contains `skipped: true`, the inner `preview` (planned rows/range for replace; range settings for clear) and the legacy fields (`replace`: `changed=false, rows_written=0, rowcount, range, sheet_id=""`; `clear`: `cleared_range, sheet_id=""`). For `clear` previews, an auto range with `end_row=0` ends at `start_row`; real runs use the sheet `row_count`.
- **Validation**: `sheet_name` is required for non-metainfo ops; `min_rows` must not exceed `max_rows`; `last_col` must be column letters; `range` must be valid A1; `values` must be an array or string; `columns` must be a string array.
- **Limits**: locating sheets is by `sheet_name` only; each read/write is a single contiguous rectangle; merged cells, formula evaluation and styles are not handled.

### feishu.bitable_read

Reads records from a Feishu Bitable (multi-dimensional table) with optional filtering and pagination.

| Field | Type | Default | Description |
|---|---|---|---|
| `app_token` | string (required) | — | Bitable `app_token` (`bascn...`) |
| `table_id` | string (required) | — | Table `table_id` (`tbl...`) |
| `field_names` | string[] | `[]` | Only read these fields; empty means all fields |
| `filter_conditions` | object[] | `[]` | Official `filter.conditions`: `[{ field_name, operator, value }]`; operators `is`/`isNot`/`contains`/`doesNotContain`/`isEmpty`/`isNotEmpty`/`isGreater`/`isGreaterEqual`/`isLess`/`isLessEqual`; `value` is normalized to `string[]` (numbers/booleans converted to strings; `isEmpty`/`isNotEmpty` become `[]`) |
| `filter_conjunction` | `and` / `or` | `and` | Official `filter.conjunction` joining `filter_conditions` |
| `filter_formula` | string | `""` | Legacy `CurrentValue.[状态]="启用"` formula parsed into official `filter.conditions` (`= == != <> > >= < <=`, `.contains("...")`, single `AND`/`OR`, `AND(...)`/`OR(...)`, string/number/boolean/`TODAY()`/`YESTERDAY()`/`TOMORROW()`); cannot be combined with non-empty `filter_conditions`; mixed/nested AND/OR or unsupported syntax fails validation |
| `max_records` | integer 1–100000 | `5000` | Maximum number of records to read |
| `output_key` | string | `records` | Output key for the records array (`rows` default in table mode); reserved keys `record_count`, `rows_affected` (and `columns`, `rowcount` in table mode) are rejected |
| `output_format` | `records` / `table` | `records` | `records`: raw `{ record_id, fields }` array; `table`: flat `fields` objects in `[output_key]` plus `columns` union and `rowcount` |

- Output: `{ [output_key]: records, record_count, [output_key]_count, rows_affected }`; `record_count`, `<output_key>_count` and `rows_affected` all equal the number of records read. Each record is `{ record_id, fields }` with the raw `fields` object; v1 has no `output_ref` and returns at most `max_records` records directly. With `output_format=table`, `[output_key]` is an array of flat `fields` objects, `columns` is the union of field names in first-seen order, and `rowcount` equals the number of rows; these rows can be passed directly to `feishu.bitable_write`.
- Request: `POST /open-apis/bitable/v1/apps/{app_token}/tables/{table_id}/records/search`; query includes `page_size = min(500, max_records - alreadyRead)` and, on later pages, `page_token`; body contains `field_names` (when non-empty) and/or `filter: { conjunction: "and"|"or", conditions: [{ field_name, operator, value: string[] }] }` (when conditions are configured). **Official contract basis**: Feishu's [Query Records](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/bitable-v1/app-table-record/search) request body and [Record Filter Parameter Guide](https://open.feishu.cn/document/docs/bitable-v1/app-table-record/record-filter-guide) define `filter` as `conjunction` plus `conditions[]` of `{field_name, operator, value}`; the legacy formula syntax is not an OpenAPI condition field, so `filter_formula` is parsed into this structure instead of sending `{formula}`.
- Pagination: reads `data.items`, `data.has_more`, `data.page_token` until `max_records` is reached or there is no next page (`has_more=false`, missing token, a repeated token, or an empty `items` page even when `has_more` is true).
- Test channel: pure read node (`sideEffects: false`), so both test and real channels perform the real read (credentials and network required) and return the same output.
- **Limits**: read-only (no writes/updates); one flat `conjunction + conditions` filter (official one-level `children` nesting is not exposed); whether formula/lookup fields can be filtered follows Feishu API limits; attachment/formula field values are returned as-is.

### feishu.bitable_write

Writes an upstream object array into a Feishu Bitable after converting values by target-field type. Supports full refresh, incremental replacement and row-count assertions; the test channel previews without writing.

| Field | Type | Default | Description |
|---|---|---|---|
| `rows` | template string / object[] | — (required) | Upstream result set template (e.g. `${query.data.rows}`); must resolve to an array of objects |
| `app_token` | string (required) | — | Bitable `app_token` |
| `table_id` | string (required) | — | Table `table_id` |
| `write_mode` | `full` / `incremental` | `full` | `full` replaces all existing records; `incremental` replaces records matched by `update_keys` |
| `update_keys` | string[] | `[]` | Required for `incremental`; fields must exist, be writable and have a value after conversion |
| `sort_field` / `sort_desc` | string / boolean | `""` / `false` | Optional sort before writing; missing/empty values always sort last, including descending |
| `expect_rows` / `min_rows` / `max_rows` | integer ≥ 0 | — | Row-count assertions; mismatch fails before any write |
| `allow_empty` | boolean | `false` | Allow full mode with `rows=[]` to clear the table; alternatively `expect_rows=0` also allows it |
| `preview_limit` | integer 1–200 | `20` | Test-channel preview rows |
| `timezone` | IANA string | `Asia/Shanghai` (or `EPS_TIMEZONE`) | Timezone for naive date strings |

- **Output**: `{ written_count, deleted_count, rows_affected, table_id, app_token, write_mode }`; `written_count` is the number of created records, `deleted_count` is the confirmed deleted count, `rows_affected` equals `written_count`.
- **Validation/preflight**: full mode with empty rows is rejected unless `allow_empty=true` or `expect_rows=0` (also in test channel/local preview). After reading field types, `update_keys` must exist and be writable (readonly/unsupported types are rejected); every row must convert to at least one writable field; incremental keys must be non-empty after conversion. All checks happen before any create/delete.
- **Conversion**: text/single-select/phone → string (rich read-back segment arrays are concatenated); number → number; multi-select → string[]; date → millisecond timestamp (`YYYY-MM-DD`, `YYYYMMDD`, `YYYYMMDDHHmmss`, ISO 8601 with `Z`/offset are supported; unparseable or ambiguous day/month strings throw instead of dropping the column); checkbox → boolean; people → `[{id}]`; URL → `{text,link}`; attachment → `[{file_token}]` (read-back attachment objects are accepted). Unknown columns, readonly fields and null values are dropped. Incremental keys are normalized by field type (text keeps commas and concatenates rich segments; multi-select/attachments sort tokens; people compare sorted ids).
- **Write/delete safety**: records are read first; creates and deletes are batched in chunks of 500; new records are created before old records are deleted. `batch_create` responses must contain one valid `record_id` per requested record, otherwise the node fails and does not delete old records. On create failure, records already created are deleted with a fresh request that does not inherit the aborted caller signal; rollback failure is logged with residual record ids. `batch_delete` confirms each `deleted=true` entry and counts only confirmed deletions; deletion failure errors report created count plus confirmed/unconfirmed delete counts.
- **Test channel**: local validation and sorting run as in a real run, then the first `preview_limit` sorted rows are returned with `skipped: true`; no credentials or network requests are used.

## Limitations

- Node.js 24+ is required (built-in `fetch`); there are no runtime npm dependencies.
- Only the APIs listed above are implemented; other Feishu resources (docs, calendar, approvals, etc.) are out of scope for v1.
- Feishu API access tokens are cached in process memory only; multi-instance deployments fetch their own tokens per process.

### Table output contract and write safety

- `feishu.sheets` (`op=read`) supports `output_format: matrix | table`: `matrix` (default) returns a 2-D array (numbers stay numbers, booleans become `"1"`/`"0"`, null becomes `""`); `table` treats the first row as headers (trimming trailing empty header cells) and returns `{ rows: object[], columns, rowcount, sheet_id }`.
- `feishu.bitable_read` supports `output_format: records | table`: `table` returns flat field objects in `rows` plus `columns` and `rowcount`, directly usable as `feishu.bitable_write`'s `rows` (write conversion accepts rich text arrays and attachment objects returned by the read API).
- `feishu.bitable_write` supports `timezone` (default `Asia/Shanghai`, also reads `EPS_TIMEZONE`) for date conversion; creates and deletes in 500-record batches; writes new records before deleting old ones; rejects empty full-mode rows by default (`allow_empty=true` or `expect_rows=0` required to clear); rolls back created records on create failure with an independent request and logs rollback failures; validates `batch_create`/`batch_delete` responses and reports confirmed counts; refuses readonly/missing/empty incremental keys and rows that convert to no writable fields; date parsing errors fail instead of silently dropping columns.
