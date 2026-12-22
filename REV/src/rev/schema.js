'use strict';
/**
 * JSON Schema (as produced by the Cheat Engine AITools MCP server) -> zod raw shape.
 *
 * AITools describes tool parameters with a loose JSON Schema where `type` may be
 * upper case ("STRING") or lower case ("string"), and `required` is a Lua table that
 * serialises either as [] or ["a","b"]. This normaliser tolerates all of that.
 */
const { z } = require('zod');

function normType(t) {
  return String(t || '').toLowerCase();
}

function isPresent(v) {
  return v !== undefined && v !== null;
}

function buildNode(schema) {
  const type = normType(schema.type);
  let node;

  if (Array.isArray(schema.enum) && schema.enum.length) {
    const values = schema.enum.filter(isPresent);
    const allStrings = values.every((v) => typeof v === 'string');
    node = allStrings && values.length > 1 ? z.enum(values) : z.any();
  } else if (type === 'string') {
    node = z.string();
  } else if (type === 'integer') {
    node = z.number().int();
  } else if (type === 'number') {
    node = z.number();
  } else if (type === 'boolean') {
    node = z.boolean();
  } else if (type === 'array') {
    node = z.array(schema.items ? buildNode(schema.items) : z.any());
  } else if (type === 'object') {
    node = z.record(z.any());
  } else {
    node = z.any();
  }

  if (typeof schema.minimum === 'number') node = node.min(schema.minimum);
  if (typeof schema.maximum === 'number') node = node.max(schema.maximum);
  if (schema.description) node = node.describe(String(schema.description));
  return node;
}

/**
 * @param {object} inputSchema  { type:'object', properties:{...}, required:[...] }
 * @returns {{ shape: object, coerced: string[] }} zod raw shape for McpServer.tool()
 */
function jsonSchemaToZodShape(inputSchema) {
  const shape = {};
  const schema = inputSchema && typeof inputSchema === 'object' ? inputSchema : {};
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  let required = Array.isArray(schema.required) ? schema.required : [];
  if (!Array.isArray(schema.required) && schema.required && typeof schema.required === 'object') {
    // Lua table that serialised as an object instead of an array
    required = Object.keys(schema.required).map((k) => schema.required[k]);
  }
  const reqSet = new Set(required.filter((r) => typeof r === 'string'));

  for (const [name, def] of Object.entries(props)) {
    if (!def || typeof def !== 'object') continue;
    let node = buildNode(def);
    // Cheat Engine accepts numbers/booleans as strings from most LLMs, so widen the
    // accepted input instead of failing the call.
    if (reqSet.has(name)) shape[name] = node;
    else shape[name] = node.optional();
  }
  return shape;
}

/** Best-effort argument normalisation before handing values to Cheat Engine. */
function coerceArgs(shape, args) {
  const out = {};
  for (const [key, value] of Object.entries(args || {})) {
    if (value === undefined) continue;
    out[key] = value;
  }
  return out;
}

module.exports = { jsonSchemaToZodShape, coerceArgs, buildNode };
