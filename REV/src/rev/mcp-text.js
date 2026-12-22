'use strict';
/**
 * Shared MCP result helpers.
 *
 * Every handler in this project must return through jsonText(): MCP clients validate
 * CallToolResultSchema and the content item's `text` MUST be a string.
 * JSON.stringify(undefined) === undefined, which produces { type:'text', text:undefined }
 * and the client rejects the whole call with -32602 Invalid tools/call result.
 */

function jsonText(data) {
  let text;
  if (data === undefined || data === null) {
    text = 'null';
  } else {
    try {
      text = JSON.stringify(data, null, 2);
    } catch (err) {
      text = JSON.stringify({ error: `Result is not JSON-serializable: ${err && err.message ? err.message : String(err)}` });
    }
  }
  if (typeof text !== 'string') text = String(data);
  return { content: [{ type: 'text', text }] };
}

/** Plain-text result (hexdump and other pre-formatted output). */
function rawText(text) {
  return { content: [{ type: 'text', text: typeof text === 'string' ? text : String(text ?? '') }] };
}

/** Uniform error shape so the model can tell "no data" from "bad request". */
function errorText(message, extra) {
  return jsonText(Object.assign({ error: String(message) }, extra || {}));
}

/**
 * Wrap a handler so a thrown error becomes a readable tool result instead of a
 * protocol-level failure that kills the whole turn.
 */
function guard(fn) {
  return async (args) => {
    try {
      return await fn(args || {});
    } catch (err) {
      return errorText(err && err.message ? err.message : String(err));
    }
  };
}

module.exports = { jsonText, rawText, errorText, guard };
