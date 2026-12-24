import type { NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META, PLUGIN_NAME, PLUGIN_VERSION } from './meta.js'
import { messageNode } from './message.js'
import { sheetsNode } from './sheets.js'
import { bitableReadNode } from './bitable.js'
import { bitableWriteNode } from './bitable-write.js'

export const name = 'feishu'
export const inject = ['nodes']

/** Minimal structural view of the host Cordis context used by this node pack (no runtime cordis import). */
export interface FeishuPluginContext {
  nodes: {
    register(definition: NodeDefinition<any, any>, options?: { plugin?: { name: string; version: string } }): () => void
  }
  effect(setup: () => () => void, label?: string): unknown
}

export const definitions: NodeDefinition<any, any>[] = [messageNode, sheetsNode, bitableReadNode, bitableWriteNode]

/** Register all Feishu nodes inside the host `nodes` service; unloading the plugin removes them. */
export function apply(ctx: FeishuPluginContext): void {
  for (const definition of definitions) {
    ctx.effect(() => ctx.nodes.register(definition), `feishu:${definition.code}`)
  }
}

const plugin = { name, inject, apply }

export default plugin
export { CATEGORY, NODE_VERSION, PLUGIN_META, PLUGIN_NAME, PLUGIN_VERSION }
export { messageNode, sheetsNode, bitableReadNode, bitableWriteNode }
export type { MessageConfig, MessageOutput, MessageTestMode, MessageType } from './message.js'
export type { SheetsConfig, SheetsOp, SheetsOutput } from './sheets.js'
export type { BitableReadConfig, BitableReadOutput, BitableRecord } from './bitable.js'
export type { BitableWriteConfig, BitableWriteOutput, FieldTypeMap } from './bitable-write.js'
export { buildMessageContent } from './message.js'
export {
  sheetsOutputsFromConfig,
  columnToNumber,
  numberToColumn,
  parseA1Range,
  readCellValue,
  stringifyWriteCell,
  trimTrailingEmptyRows,
  prepareWriteRows,
  parseValuesInput,
} from './sheets.js'
export { bitableOutputsFromConfig } from './bitable.js'
export {
  checkRowCount,
  computeRecordsToDelete,
  convertRows,
  normKeyValue,
  buildKey,
  toTimestamp,
  CREATE_CHUNK_SIZE,
  DELETE_CHUNK_SIZE,
} from './bitable-write.js'
export { clearTokenCache, FeishuApiError, getTenantToken, readFeishuCredentials, DEFAULT_BASE_URL, DEFAULT_TIMEOUT_MS } from './client.js'
export type { FeishuApiErrorInit, FeishuCredentials, FeishuRequestOptions } from './client.js'
