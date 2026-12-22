'use strict';
/**
 * Generates src/rev/ce-catalog.js from vendor/aitools/mcpserver.lua.
 *
 * The Cheat Engine AITools extension declares its MCP tools with
 *   MCPServer.registerTool(name, description, properties, required, function(args) ... end)
 * which is pure data for the first four arguments.  Extracting it here means the
 * rev-mcp server can advertise the full CE tool surface even when Cheat Engine is not
 * running, so `node dist/rev-mcp.cjs` works out of the box and the live `tools/list`
 * handshake only has to *confirm / extend* the catalog.
 *
 * Usage:  node scripts/gen-ce-catalog.js [--check]
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const LUA = path.join(ROOT, 'vendor', 'aitools', 'mcpserver.lua');
const OUT = path.join(ROOT, 'src', 'rev', 'ce-catalog.js');

const ID_START = /[A-Za-z_]/;
const ID_CHAR = /[A-Za-z0-9_]/;

class LuaParseError extends Error {}

function isTrivia(s, i) {
  const c = s[i];
  return c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\v' || c === '\f';
}

/** Skip whitespace and comments ('-- line', '--[[ block ]]'). Returns new index. */
function skipTrivia(s, i) {
  for (;;) {
    while (i < s.length && isTrivia(s, i)) i++;
    if (s[i] === '-' && s[i + 1] === '-') {
      i += 2;
      if (s[i] === '[' && s[i + 1] === '[') {
        const end = s.indexOf(']]', i + 2);
        if (end < 0) throw new LuaParseError('unterminated block comment');
        i = end + 2;
        continue;
      }
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    return i;
  }
}

function readLongString(s, i) {
  // i points at '[' of [[ ... ]] (possibly with [=,[==[ ... )
  let j = i + 1;
  let level = 0;
  while (s[j] === '=') {
    level++;
    j++;
  }
  if (s[j] !== '[') throw new LuaParseError('malformed long string at ' + i);
  j++;
  if (s[j] === '\r') j++;
  if (s[j] === '\n') j++;
  const closer = ']' + '='.repeat(level) + ']';
  const end = s.indexOf(closer, j);
  if (end < 0) throw new LuaParseError('unterminated long string');
  return { value: s.slice(j, end), next: end + closer.length };
}

function readQuoted(s, i) {
  const quote = s[i];
  let out = '';
  let j = i + 1;
  while (j < s.length) {
    const c = s[j];
    if (c === '\\') {
      const n = s[j + 1];
      const map = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' };
      if (map[n] !== undefined) {
        out += map[n];
        j += 2;
      } else if (n >= '0' && n <= '9') {
        let k = j + 1;
        let num = '';
        while (k < s.length && num.length < 3 && s[k] >= '0' && s[k] <= '9') num += s[k++];
        out += String.fromCharCode(Number(num));
        j = k;
      } else {
        out += n === undefined ? '' : n;
        j += 2;
      }
      continue;
    }
    if (c === quote) return { value: out, next: j + 1 };
    out += c;
    j++;
  }
  throw new LuaParseError('unterminated string literal');
}

function readNumber(s, i) {
  const m = /^(0[xX][0-9a-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(s.slice(i, i + 32));
  if (!m) throw new LuaParseError('bad number at ' + i);
  return { value: Number(m[1]), next: i + m[1].length };
}

/**
 * Read one Lua value. `stopAtFunction` marks the boundary where a callback begins
 * (registerTool's 5th argument), which we never need to parse.
 */
function readValue(s, i, depth = 0) {
  if (depth > 24) throw new LuaParseError('Lua value nested too deep');
  i = skipTrivia(s, i);
  const c = s[i];
  if (c === '{') return readTable(s, i, depth);
  if (c === '"' || c === "'") return readQuoted(s, i);
  if (c === '[') {
    const r = readLongString(s, i);
    return { value: r.value, next: r.next, stopped: false };
  }
  if (c === '-' || (c >= '0' && c <= '9')) return readNumber(s, i);
  const idMatch = /^[A-Za-z_]\w*/.exec(s.slice(i));
  if (!idMatch) throw new LuaParseError(`unexpected character "${c}" at offset ${i}`);
  const word = idMatch[0];
  if (word === 'true' || word === 'false') return { value: word === 'true', next: i + word.length };
  if (word === 'nil') return { value: null, next: i + word.length };
  if (word === 'function') return { value: undefined, next: i, stopped: true };
  // Any other identifier is a variable reference we cannot resolve statically.
  return { value: undefined, next: i + word.length, reference: word };
}

function readTable(s, i, depth) {
  // i points at '{'
  const obj = {};
  const arr = [];
  let isList = true;
  let j = i + 1;
  for (;;) {
    j = skipTrivia(s, j);
    if (s[j] === '}') {
      j++;
      break;
    }
    if (j >= s.length) throw new LuaParseError('unterminated table');

    let key = null;
    const save = j;
    if (s[j] === '[') {
      const k = readValue(s, j + 1, depth + 1);
      j = skipTrivia(s, k.next);
      if (s[j] !== ']') throw new LuaParseError('expected ] closing table key');
      j++;
      j = skipTrivia(s, j);
      if (s[j] !== '=') throw new LuaParseError('expected = after table key');
      key = String(k.value);
      j++;
    } else {
      const lookahead = /^([A-Za-z_]\w*)\s*=(?!=)/.exec(s.slice(j, j + 128));
      if (lookahead) {
        key = lookahead[1];
        j += lookahead[0].length;
      }
    }

    if (key !== null) isList = false;
    const res = readValue(s, j, depth + 1);
    if (res.stopped) return { value: isList ? arr : obj, next: j, stopped: true };
    const val = res.value === undefined ? (res.reference ? { __lua: res.reference } : null) : res.value;
    if (key === null) arr.push(val);
    else obj[key] = val;
    j = skipTrivia(s, res.next);
    if (s[j] === ',' || s[j] === ';') j++;
  }
  if (isList) return { value: arr, next: j };
  for (let n = 1; n <= arr.length; n++) obj[n] = arr[n - 1];
  return { value: obj, next: j };
}

/** Parse the argument list of one MCPServer.registerTool( ... ) call. */
function readArgs(s, i) {
  // i points at '('
  const args = [];
  let j = skipTrivia(s, i + 1);
  for (;;) {
    if (s[j] === ')') {
      j++;
      break;
    }
    if (j >= s.length) throw new LuaParseError('unterminated call');
    const res = readValue(s, j);
    if (res.stopped) return { args, next: j, stopped: true };
    args.push(res.value);
    j = skipTrivia(s, res.next);
    if (s[j] === ',') {
      j++;
      continue;
    }
    if (s[j] === ')') {
      j++;
      break;
    }
    throw new LuaParseError(`expected , or ) at offset ${j}`);
  }
  return { args, next: j };
}

function extractTools(src) {
  const tools = [];
  const re = /MCPServer\.registerTool\s*\(/g;
  let m;
  while ((m = re.exec(src))) {
    const open = m.index + m[0].lastIndexOf('(');
    const { args, next } = readArgs(src, open);
    const [name, description, properties, required] = args;
    // `function MCPServer.registerTool(name, description, ...)` is the declaration, not a call.
    if (typeof name !== 'string') {
      re.lastIndex = Math.max(next, m.index + m[0].length);
      continue;
    }

    const props = {};
    if (properties && typeof properties === 'object') {
      for (const [pk, pv] of Object.entries(properties)) {
        if (!/^[A-Za-z_]\w*$/.test(pk)) continue;
        if (!pv || typeof pv !== 'object') continue;
        const node = {};
        for (const [field, val] of Object.entries(pv)) {
          if (Array.isArray(val)) node.enum = val;
          else if (typeof val === 'string') node[field] = field === 'type' ? val.toLowerCase() : val;
          else if (typeof val === 'number' || typeof val === 'boolean') node[field] = val;
        }
        if (!node.type) node.type = 'string';
        props[pk] = node;
      }
    }

    const req = Array.isArray(required) ? required.filter((r) => typeof r === 'string') : [];
    tools.push({
      name,
      description: typeof description === 'string' ? description : '',
      inputSchema: { type: 'object', properties: props, required: req },
    });
    re.lastIndex = Math.max(next, m.index + m[0].length);
  }
  return tools;
}

function main() {
  const check = process.argv.includes('--check');
  if (!fs.existsSync(LUA)) {
    console.error('mcpserver.lua not found at ' + LUA);
    process.exit(2);
  }
  const src = fs.readFileSync(LUA, 'utf8').replace(/^\uFEFF/, '');
  const tools = extractTools(src).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: {
      type: 'object',
      properties: t.inputSchema.properties,
      required: t.inputSchema.required,
    },
  }));

  if (!tools.length) {
    console.error('No tools extracted - the Lua layout changed.');
    process.exit(2);
  }
  const names = new Set(tools.map((t) => t.name));
  if (names.size !== tools.length) {
    console.error('Duplicate tool names in catalog: ' + tools.map((t) => t.name).join(', '));
    process.exit(2);
  }

  const hash = crypto.createHash('sha256').update(src).digest('hex').slice(0, 16);
  const body =
    "'use strict';\n" +
    '// GENERATED by scripts/gen-ce-catalog.js -- do not edit by hand.\n' +
    `// Source: vendor/aitools/mcpserver.lua (sha256 ${hash})\n` +
    'module.exports = ' +
    JSON.stringify({ source: 'vendor/aitools/mcpserver.lua', sourceHash: hash, tools }, null, 2) +
    ';\n';

  if (check) {
    const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (current !== body) {
      console.error('ce-catalog.js is out of date. Run: node scripts/gen-ce-catalog.js');
      process.exit(1);
    }
    console.log(`catalog up to date (${tools.length} tools)`);
    return;
  }

  fs.writeFileSync(OUT, body, 'utf8');
  console.log(`Wrote ${path.relative(ROOT, OUT)} with ${tools.length} tools:`);
  for (const t of tools) {
    const props = Object.entries(t.inputSchema.properties)
      .map(([k, v]) => `${k}:${v.type}${t.inputSchema.required.includes(k) ? '!' : ''}`)
      .join(' ');
    console.log(`  ${t.name.padEnd(28)} ${props}`);
  }
}

main();
