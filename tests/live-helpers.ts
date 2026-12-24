import { FeishuApiError } from '../src/client.js'

/**
 * Error codes that mean the temporary Base/resource no longer exists.
 * Observed in live cleanup: GET bitable app after Drive DELETE returns
 * HTTP 200 with code=1002, msg="has been deleted".
 */
const BASE_DELETED_ERROR_CODES = new Set(['1002', '1254040', '1254003', '1061003', '1061007', '91402'])

/** True only for errors that conclusively mean the test Base is already deleted. */
export function isBaseDeletedError(error: unknown): boolean {
  if (!(error instanceof FeishuApiError)) return false
  if (error.status === 404) return true
  const code = error.code === undefined || error.code === null ? '' : String(error.code)
  if (BASE_DELETED_ERROR_CODES.has(code)) return true
  // Inspect only the API detail (without our own apiName prefix, which could
  // itself contain words like "已删除").
  const prefix = `飞书 API ${error.apiName} 失败`
  const detail = error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message
  return /has been deleted|already deleted|已被删除|已删除/i.test(detail)
}
