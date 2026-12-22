'use strict';
/**
 * Static-analysis toolset for the rev-mcp server.
 *
 * Thin MCP layer over src/rev/pe.js (pure-Node PE parser, no Ghidra / r2 / dumpbin),
 * so these tools work on any Windows box with only node in PATH.
 *
 * Conventions that must not break:
 *  - every handler runs through guard() + jsonText()/rawText() so a bad path returns a
 *    readable result instead of a protocol error;
 *  - results are trimmed by default (limit/flat/filter) because a full resource tree of
 *    Cheat Engine is thousands of rows and would flood the model context.
 */
const fs = require('fs');
const path = require('path');
const pe = require('./pe');
const { jsonText, rawText, guard } = require('./mcp-text');

// Cheat Engine's main binary is tens of MB; anything past this is refused rather than
// slurped into memory on every tool call.
const MAX_FILE = 512 * 1024 * 1024;
const CACHE_LIMIT = 3;

const cache = new Map();

function statFile(p) {
  const abs = path.resolve(String(p));
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new Error(`File not found: ${abs}`);
  }
  if (st.isDirectory()) throw new Error(`Path is a directory, expected a file: ${abs}`);
  if (st.size > MAX_FILE) {
    throw new Error(`File too large: ${abs} (${st.size} bytes, limit ${MAX_FILE})`);
  }
  return { abs, st };
}

function loadFile(p) {
  const { abs, st } = statFile(p);
  const key = `${abs}|${st.size}|${st.mtimeMs}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const entry = { file: abs, size: st.size, mtime: st.mtimeMs, buf: fs.readFileSync(abs) };
  cache.set(key, entry);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return entry;
}

function loadPE(p) {
  const entry = loadFile(p);
  if (!entry.parsed) entry.parsed = pe.parsePE(entry.buf, { path: entry.file });
  return entry.parsed;
}

function requirePE(p) {
  const parsed = loadPE(p);
  if (!parsed.valid) {
    throw new Error(`Not a valid PE file: ${parsed.path || p}${parsed.errors.length ? ` (${parsed.errors.join('; ')})` : ''}`);
  }
  return parsed;
}

// ---------------------------------------------------------------- helpers

const GUARD_FLAGS = [
  [0x0001, 'CF_ENABLE_FAULT_TOLERANT'],
  [0x0002, 'CF_INJECT_SYSCALL_ONLY'],
  [0x0004, 'CF_FUNCTION_TABLE_PRESENT'],
  [0x0008, 'CF_SECURITY_COOKIE_EXTENSION'],
  [0x0010, 'CF_PROTECT_DELAY_LOAD_IATT'],
  [0x0020, 'CF_XFG'],
  [0x0100, 'CF_ICALL'],
  [0x0200, 'CF_JIT'],
  [0x0400, 'CF_LONG_STEM'],
  [0x0800, 'CF_EXPORT_SUPPRESSION_INFO_PRESENT'],
  [0x1000, 'CF_EXPORT_SUPPRESSION_ENABLE'],
  [0x2000, 'CF_CET_COMPATIBLE'],
  [0x4000, 'CF_SHADOW_STACK'],
];

function decodeBits(value, table) {
  const names = [];
  for (const [bit, name] of table) if (value & bit) names.push(name);
  return names;
}

function toNumber(v, fallback = 0) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = v.trim().toLowerCase().startsWith('0x') ? parseInt(v.slice(2), 16) : Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function trunc(s, n) {
  const str = String(s ?? '');
  return str.length > n ? `${str.slice(0, n)}...` : str;
}

/** Compact section row reused by several tools. */
function sectionRow(s) {
  return {
    name: s.name,
    va: s.virtualAddressHex,
    virtualSize: s.virtualSize,
    rawSize: s.sizeOfRawData,
    rawOffset: s.pointerToRawData,
    flags: s.characteristicsNames,
    entropy: s.entropy,
    x: s.executable,
    w: s.writable,
    r: s.readable,
    looksPacked: s.looksPacked,
  };
}

function overview(parsed) {
  const oh = parsed.optionalHeader || {};
  const fh = parsed.fileHeader || {};
  return {
    file: parsed.path,
    size: parsed.size,
    valid: parsed.valid,
    errors: parsed.errors,
    format: parsed.is64 ? 'PE32+' : 'PE32',
    machine: fh.machineName,
    subsystem: oh.subsystemName,
    isDll: fh.isDLL,
    isDriver: fh.isDriver,
    timestamp: fh.timestamp,
    timeDateStamp: fh.timeDateStamp,
    imageBase: oh.imageBaseHex,
    entryPoint: { rva: oh.entryPointHex, va: oh.entryPointVa },
    sizeOfImage: oh.sizeOfImage,
    sizeOfHeaders: oh.sizeOfHeaders,
    fileAlignment: oh.fileAlignment,
    sectionAlignment: oh.sectionAlignment,
    checkSum: oh.checkSumHex,
    fileCharacteristics: fh.characteristicsNames,
    dllCharacteristics: { value: `0x${(oh.dllCharacteristics || 0).toString(16)}`, names: oh.dllCharacteristicsNames },
    sections: (parsed.sections || []).map(sectionRow),
    directories: (parsed.dataDirectories || []).filter((d) => d.present).map((d) => ({ name: d.name, rva: d.rvaHex, size: d.size })),
    imports: parsed.imports ? { dlls: parsed.imports.dllCount, functions: parsed.imports.functionCount, delay: (parsed.imports.delay || []).length } : null,
    exports: parsed.exports ? { name: parsed.exports.name, functions: parsed.exports.numberOfFunctions, named: parsed.exports.numberOfNames } : null,
    resources: parsed.resources ? { types: parsed.resources.typeCount, entries: parsed.resources.entryCount, summary: (parsed.resources.types || []).map((t) => `${t.name}x${t.count}`) } : null,
    debug: (parsed.debug || []).map((d) => ({ type: d.typeName, pdb: d.codeView ? trunc(d.codeView.pdbPath, 160) : null })),
    tls: !!parsed.tls,
    dotnet: parsed.clr ? !!parsed.clr.isDotNet : false,
    relocations: parsed.relocations ? { present: parsed.relocations.present, blocks: parsed.relocations.blocks, entries: parsed.relocations.entries } : null,
    certificate: parsed.security ? { signed: parsed.security.signed, signers: (parsed.security.names || []).slice(0, 8) } : null,
    versionInfo: parsed.versionInfo ? parsed.versionInfo.keys : null,
    richHeader: parsed.richHeader ? { tools: parsed.richHeader.toolCount, hash: parsed.richHeader.hash } : null,
    overlay: parsed.overlay ? { present: parsed.overlay.present, size: parsed.overlay.size, entropy: parsed.overlay.entropy } : null,
    hashes: parsed.hashes,
    imphash: parsed.imphash,
    packMarkers: parsed.packMarkers,
    detected: parsed.detected,
    anomalies: parsed.anomalies,
  };
}

// ---------------------------------------------------------------- tools

function registerStaticTools(server, deps = {}) {
  const z = deps.z || require('zod');
  const registered = [];
  const add = (name, description, shape, handler) => {
    server.tool(name, description, shape, guard(handler));
    registered.push(name);
  };
  const fileArg = { path: z.string().describe('Absolute path to the PE / binary file') };

  add(
    'pe_analyze',
    'Full static PE analysis, compact overview: headers, sections+entropy, directories, import/export counts, resources, debug/PDB, certificate, version info, hashes, imphash, packer + compiler detection, anomalies',
    fileArg,
    async ({ path: p }) => jsonText(overview(requirePE(p)))
  );

  add(
    'pe_headers',
    'Raw DOS / file / optional headers with decoded characteristics, plus the full data-directory table',
    Object.assign({}, fileArg, { raw: z.boolean().optional().describe('Include every optional-header field instead of the annotated summary (default false)') }),
    async ({ path: p, raw }) => {
      const parsed = requirePE(p);
      if (raw) {
        return jsonText({
          dosHeader: parsed.dosHeader,
          fileHeader: parsed.fileHeader,
          optionalHeader: parsed.optionalHeader,
          dataDirectories: parsed.dataDirectories,
          peOffset: parsed.peOffset,
        });
      }
      const oh = parsed.optionalHeader;
      return jsonText({
        peOffset: parsed.peOffset,
        dosHeader: parsed.dosHeader,
        fileHeader: parsed.fileHeader,
        optionalHeader: {
          magic: oh.magic,
          format: oh.pe32p ? 'PE32+' : 'PE32',
          linkerVersion: oh.linkerVersion,
          sizeOfCode: oh.sizeOfCode,
          sizeOfInitializedData: oh.sizeOfInitializedData,
          sizeOfUninitializedData: oh.sizeOfUninitializedData,
          addressOfEntryPoint: oh.entryPointHex,
          entryPointVa: oh.entryPointVa,
          baseOfCode: oh.baseOfCode,
          baseOfData: oh.baseOfData,
          imageBase: oh.imageBaseHex,
          sectionAlignment: oh.sectionAlignment,
          fileAlignment: oh.fileAlignment,
          osVersion: oh.osVersion,
          imageVersion: oh.imageVersion,
          subsystemVersion: oh.subsystemVersion,
          sizeOfImage: oh.sizeOfImage,
          sizeOfHeaders: oh.sizeOfHeaders,
          checkSum: oh.checkSumHex,
          subsystem: `${oh.subsystem} (${oh.subsystemName})`,
          dllCharacteristics: `0x${(oh.dllCharacteristics || 0).toString(16)} -> ${(oh.dllCharacteristicsNames || []).join(', ') || 'none'}`,
          sizeOfStackReserve: oh.sizeOfStackReserve,
          sizeOfStackCommit: oh.sizeOfStackCommit,
          sizeOfHeapReserve: oh.sizeOfHeapReserve,
          sizeOfHeapCommit: oh.sizeOfHeapCommit,
          loaderFlags: oh.loaderFlags,
          numberOfRvaAndSizes: oh.numberOfRvaAndSizes,
        },
        dataDirectories: parsed.dataDirectories,
      });
    }
  );

  add(
    'pe_sections',
    'Section table: VA, raw pointer, characteristics, Shannon entropy and packed heuristics; also lists sections that have no raw data',
    Object.assign({}, fileArg, { minEntropy: z.number().optional().describe('Only report sections at or above this entropy (0-8)') }),
    async ({ path: p, minEntropy }) => {
      const parsed = requirePE(p);
      let rows = (parsed.sections || []).map((s) => Object.assign({ index: s.index, nameHex: s.nameHex }, sectionRow(s)));
      if (typeof minEntropy === 'number') rows = rows.filter((r) => r.entropy >= minEntropy);
      return jsonText({
        file: parsed.path,
        sectionTableOffset: parsed.sectionTableOffset,
        count: rows.length,
        executable: rows.filter((r) => r.x).map((r) => r.name),
        writable: rows.filter((r) => r.w).map((r) => r.name),
        rwx: rows.filter((r) => r.x && r.w).map((r) => r.name),
        sections: rows,
      });
    }
  );

  add(
    'pe_imports',
    'Import table per DLL (name/hint/ordinal), delay imports, and the ordinal-only count; optional dll filter',
    Object.assign({}, fileArg, {
      dll: z.string().optional().describe('Only this DLL (substring, case-insensitive)'),
      flat: z.boolean().optional().describe('Return one flat "dll!function" list instead of grouped modules (compact)'),
      limit: z.number().optional().describe('Max functions per module (default 200)'),
    }),
    async ({ path: p, dll, flat, limit }) => {
      const parsed = requirePE(p);
      const imp = parsed.imports || { modules: [], delay: [], dllCount: 0, functionCount: 0 };
      const cap = toNumber(limit, 200) || 200;
      const needle = dll ? String(dll).toLowerCase() : null;
      let modules = imp.modules || [];
      if (needle) modules = modules.filter((m) => String(m.dll).toLowerCase().includes(needle));
      if (flat) {
        const all = imp.functions || [];
        const rows = (needle ? all.filter((f) => String(f.dll).toLowerCase().includes(needle)) : all).map(
          (f) => `${f.dll}!${f.ordinal ? `ordinal#${f.ordinal}` : f.name}`
        );
        return jsonText({
          dllCount: imp.dllCount,
          functionCount: imp.functionCount,
          returned: rows.length,
          functions: rows.slice(0, 2000),
          truncated: rows.length > 2000,
        });
      }
      return jsonText({
        dllCount: imp.dllCount,
        functionCount: imp.functionCount,
        imphash: parsed.imphash,
        moduleCount: modules.length,
        modules: modules.map((m) => ({
          dll: m.dll,
          forwarded: m.forwarded,
          bound: m.bound,
          timeDateStamp: m.timeDateStamp,
          total: (m.functions || []).length,
          functions: (m.functions || []).slice(0, cap).map((f) => (f.ordinal ? `ordinal#${f.ordinal}` : f.name)),
          truncated: (m.functions || []).length > cap,
        })),
        delay: imp.delay || [],
      });
    }
  );

  add(
    'pe_exports',
    'Export directory: DLL name, base, ordinal/function counts and entries (name, ordinal, RVA, forward target)',
    Object.assign({}, fileArg, {
      filter: z.string().optional().describe('Substring filter on export name (case-insensitive)'),
      limit: z.number().optional().describe('Max entries (default 300)'),
    }),
    async ({ path: p, filter, limit }) => {
      const parsed = requirePE(p);
      if (!parsed.exports) return jsonText({ file: parsed.path, exports: null, note: 'no export directory (typical for EXE)' });
      const cap = toNumber(limit, 300) || 300;
      const e = parsed.exports;
      let entries = e.entries || [];
      if (filter) entries = entries.filter((x) => String(x.name || '').toLowerCase().includes(String(filter).toLowerCase()));
      return jsonText({
        file: parsed.path,
        name: e.name,
        base: e.base,
        numberOfFunctions: e.numberOfFunctions,
        numberOfNames: e.numberOfNames,
        returned: entries.slice(0, cap).length,
        truncated: entries.length > cap,
        entries: entries.slice(0, cap),
      });
    }
  );

  add(
    'pe_resources',
    'Resource tree: type summary (RT_*), per-type counts, and entries with id/name, language, RVA, size, codepage',
    Object.assign({}, fileArg, {
      type: z.string().optional().describe('Resource type filter, name (ICON/MANIFEST/VERSION/RCDATA) or numeric id'),
      limit: z.number().optional().describe('Max entries (default 200, hard cap 5000)'),
      dumpIcon: z.boolean().optional().describe('For ICON resources also report the decoded icon directory (width/height/planes/bpp)'),
    }),
    async ({ path: p, type, limit, dumpIcon }) => {
      const parsed = requirePE(p);
      if (!parsed.resources) return jsonText({ file: parsed.path, resources: null, note: 'no resource directory' });
      const r = parsed.resources;
      const cap = Math.min(toNumber(limit, 200) || 200, 5000);
      let typeId = null;
      let typeName = null;
      if (type) {
        const token = String(type).trim();
        if (/^\d+$/.test(token)) {
          typeId = Number(token);
          typeName = pe.RT_NAME[typeId] || null;
        } else {
          typeName = token.toUpperCase();
          const match = Object.keys(pe.RT_NAME).find((k) => pe.RT_NAME[k] === typeName);
          if (match === undefined) {
            return jsonText({ error: `Unknown resource type "${token}"`, hint: 'use a name from pe_reference_tables(RT_NAME) or a numeric id' });
          }
          typeId = Number(match);
        }
      }
      let entries = r.entries || [];
      if (typeName) entries = entries.filter((e) => String(e.type).toUpperCase() === typeName);
      else if (typeId !== null) entries = entries.filter((e) => e.typeId === typeId);
      const out = {
        file: parsed.path,
        rva: r.rva,
        offset: r.offset,
        size: r.size,
        typeCount: r.typeCount,
        entryCount: r.entryCount,
        types: r.types,
        byType: r.byType,
        returned: Math.min(entries.length, cap),
        truncated: entries.length > cap,
        entries: entries.slice(0, cap),
      };
      if (dumpIcon) {
        const entry = entries.find((e) => /ICON/i.test(String(e.type)));
        if (entry && entry.offset) {
          const buf = loadFile(p).buf;
          const count = entry.offset + 2 <= buf.length ? buf.readUInt16LE(entry.offset) : 0;
          const items = [];
          for (let i = 0; i < Math.min(count, 64); i++) {
            const o = entry.offset + 6 + i * 16;
            if (o + 16 > buf.length) break;
            items.push({
              width: buf[o] || 256,
              height: buf[o + 1] || 256,
              colorCount: buf[o + 2],
              planes: buf.readUInt16LE(o + 4),
              bitCount: buf.readUInt16LE(o + 6),
              bytesInRes: buf.readUInt32LE(o + 8),
              imageOffset: buf.readUInt32LE(o + 12),
            });
          }
          out.iconDirectory = { count, items };
        }
      }
      return jsonText(out);
    }
  );

  add(
    'pe_version',
    'VS_VERSIONINFO: FixedFileInfo plus StringFileInfo keys (CompanyName/ProductVersion/FileDescription...) and VarFileInfo.Translation',
    fileArg,
    async ({ path: p }) => {
      const parsed = requirePE(p);
      if (!parsed.versionInfo) return jsonText({ file: parsed.path, versionInfo: null, note: 'no version resource' });
      const v = parsed.versionInfo;
      return jsonText({
        file: parsed.path,
        source: v.source,
        resourceRva: v.resourceRva,
        resourceOffset: v.resourceOffset,
        resourceSize: v.resourceSize,
        fixedFileInfo: v.fixedFileInfo,
        keys: v.keys,
        vars: v.vars,
        shellComparison: {
          fileVersion: parsed.versionInfo.keys.FileVersion || null,
          productVersion: parsed.versionInfo.keys.ProductVersion || null,
        },
      });
    }
  );

  add(
    'pe_debug',
    'Debug directory: CODEVIEW (RSDS/NB10/NFTE/ELF) with PDB path, GUID/age, and every entry type — the fastest way to tell FPC from MSVC and to recover build paths',
    fileArg,
    async ({ path: p }) => {
      const parsed = requirePE(p);
      const list = parsed.debug || [];
      return jsonText({
        file: parsed.path,
        count: list.length,
        entries: list,
        pdbs: list.filter((d) => d.codeView && d.codeView.pdbPath).map((d) => d.codeView.pdbPath),
      });
    }
  );

  add(
    'pe_tls',
    'TLS directory: callback VA list, raw data range, callback count (a common place for anti-debug / packer stubs)',
    fileArg,
    async ({ path: p }) => {
      const parsed = requirePE(p);
      if (!parsed.tls) return jsonText({ file: parsed.path, tls: null, note: 'no TLS directory' });
      const entry = loadFile(p);
      const tls = parsed.tls;
      // IMAGE_TLS_DIRECTORY stores absolute addresses (the loader rebases them), not RVAs.
      const cbAddr = toNumber(tls.addressOfCallBacks, 0);
      const base = parsed.optionalHeader.imageBase || 0;
      const cbOff = pe.rvaToOffset(parsed.sections, cbAddr - base);
      const callbacks = [];
      if (cbOff !== null && cbOff !== undefined) {
        const ptr = parsed.is64 ? 8 : 4;
        for (let i = 0; i < Math.max(1, tls.callbackCount); i++) {
          const o = cbOff + i * ptr;
          if (o + ptr > entry.buf.length) break;
          const v = ptr === 8 ? Number(entry.buf.readBigUInt64LE(o)) : entry.buf.readUInt32LE(o);
          if (v === 0) break;
          const cbRva = v - base;
          callbacks.push({ va: `0x${v.toString(16)}`, rva: `0x${cbRva.toString(16)}`, fileOffset: (() => { const f = pe.rvaToOffset(parsed.sections, cbRva); return f === null || f === undefined ? null : `0x${f.toString(16)}`; })() });
        }
      }
      return jsonText({ file: parsed.path, ...tls, callbackTableRva: `0x${(cbAddr - base).toString(16)}`, callbacks });
    }
  );

  add(
    'pe_loadconfig',
    'Load Configuration: SEH table, guard flags decoded (CFG/ICALL/CET/shadow-stack), and whether CF is actually enforced',
    fileArg,
    async ({ path: p }) => {
      const parsed = requirePE(p);
      if (!parsed.loadConfig) return jsonText({ file: parsed.path, loadConfig: null, note: 'no load config directory' });
      const lc = parsed.loadConfig;
      return jsonText({
        file: parsed.path,
        ...lc,
        guardFlagNames: typeof lc.guardFlags === 'number' ? decodeBits(lc.guardFlags, GUARD_FLAGS) : [],
        cfgEnabled: !!(parsed.optionalHeader.dllCharacteristics & 0x4000),
      });
    }
  );

  add(
    'pe_relocs',
    'Base relocation table: block count, entry count, per-type breakdown (missing relocs = cannot ASLR-rebase)',
    fileArg,
    async ({ path: p }) => {
      const parsed = requirePE(p);
      return jsonText({ file: parsed.path, ...(parsed.relocations || {}) });
    },
  );

  add(
    'pe_certificates',
    'CMS/ Authenticode certificate directory: signer chain, validity times, SHA1/MD5 thumbprints, declared vs actual length, covered byte range',
    fileArg,
    async ({ path: p }) => {
      const parsed = requirePE(p);
      if (!parsed.security) return jsonText({ file: parsed.path, signed: false, note: 'no certificate directory (unsigned)' });
      return jsonText(Object.assign({ file: parsed.path }, parsed.security));
    }
  );

  add(
    'pe_rich',
    'Rich header: XOR key, per-toolchain component ids/versions/counts and the Rich block hash (compiler fingerprint)',
    fileArg,
    async ({ path: p }) => {
      const parsed = requirePE(p);
      return jsonText({ file: parsed.path, richHeader: parsed.richHeader || null, note: parsed.richHeader ? null : 'no Rich header (non-MSVC toolchain, e.g. FreePascal/Go/Rust)' });
    }
  );

  add(
    'pe_dotnet',
    'CLR header for managed images: runtime version, metadata signature, stream presence (null for native binaries)',
    fileArg,
    async ({ path: p }) => {
      const parsed = requirePE(p);
      return jsonText({ file: parsed.path, clr: parsed.clr });
    },
  );

  add(
    'pe_overlay',
    'Data appended after the last section (installers, payloads, signatures): offset, size, entropy and a hex preview',
    Object.assign({}, fileArg, { previewBytes: z.number().optional().describe('Preview length (default 32)') }),
    async ({ path: p, previewBytes }) => {
      const parsed = requirePE(p);
      const ov = parsed.overlay;
      if (!ov || !ov.present) return jsonText({ file: parsed.path, overlay: { present: false, size: 0 } });
      const entry = loadFile(p);
      const n = Math.min(toNumber(previewBytes, 32) || 32, 4096);
      return jsonText({
        file: parsed.path,
        ...ov,
        preview: pe.hexdump(entry.buf, ov.offset, n),
        sha256: pe.hashBytes(entry.buf.subarray(ov.offset, ov.offset + ov.size)).sha256,
      });
    }
  );

  add(
    'file_hashes',
    'File digests: MD5 / SHA1 / SHA256 (+ optional SHA512) and imphash for correlation across samples',
    Object.assign({}, fileArg, { sha512: z.boolean().optional().describe('Also compute SHA512 (default false)') }),
    async ({ path: p, sha512 }) => {
      const entry = loadFile(p);
      const hashes = pe.hashFile(entry.file, sha512 ? ['md5', 'sha1', 'sha256', 'sha512'] : ['md5', 'sha1', 'sha256']);
      const out = { file: entry.file, size: entry.size, hashes };
      try {
        const parsed = requirePE(p);
        out.imphash = parsed.imphash;
        out.richHash = parsed.richHeader ? parsed.richHeader.hash : null;
      } catch {
        /* not a PE — hashes are still useful */
      }
      return jsonText(out);
    }
  );

  add(
    'strings_extract',
    'Extract ASCII / UTF-16 strings with min length, encoding, limit, substring filter and section scoping',
    Object.assign({}, fileArg, {
      min: z.number().optional().describe('Minimum string length (default 4)'),
      encoding: z.enum(['ascii', 'utf16', 'both']).optional().describe('Default "both"'),
      offset: z.number().optional().describe('Start file offset (default 0)'),
      length: z.number().optional().describe('Window length from offset'),
      sectionName: z.string().optional().describe('Scope to one section, wins over offset/length'),
      filter: z.string().optional().describe('Substring filter, case-insensitive'),
      limit: z.number().optional().describe('Max strings to return (default 300)'),
    }),
    async ({ path: p, min, encoding, offset, length, sectionName, filter, limit }) => {
      const entry = loadFile(p);
      const hits = pe.findStrings(entry.buf, {
        min: toNumber(min, 4) || 4,
        encoding: encoding || 'both',
        offset: toNumber(offset, 0),
        length: length === undefined ? entry.size : toNumber(length, entry.size),
        sectionName: sectionName || null,
        filter: filter || null,
        limit: toNumber(limit, 300) || 300,
      });
      return jsonText({ file: entry.file, count: hits.length, strings: hits.map((h) => ({ offset: `0x${h.offset.toString(16)}`, encoding: h.encoding, text: h.text })) });
    }
  );

  add(
    'aob_scan_file',
    'Scan a file for an AOB / byte pattern with "??" wildcards (e.g. "48 89 5C 24 ?? 57"), reports file offset, section, RVA and runtime VA',
    Object.assign({}, fileArg, {
      pattern: z.string().describe('Hex pattern, wildcard = "??", accepts "AA-BB" or "x:aa bb" forms'),
      max: z.number().optional().describe('Max hits (default 100)'),
      sectionName: z.string().optional().describe('Restrict scan to one section'),
      offset: z.number().optional().describe('Start file offset'),
      length: z.number().optional().describe('Window length from offset'),
    }),
    async ({ path: p, pattern, max, sectionName, offset, length }) => {
      const entry = loadFile(p);
      let parsed = null;
      try {
        parsed = requirePE(p);
      } catch {
        /* raw blob: scan without RVA mapping */
      }
      const compiled = pe.parsePattern(pattern);
      const hits = pe.searchPattern(entry.buf, compiled, {
        max: toNumber(max, 100) || 100,
        offset: toNumber(offset, 0),
        length: length === undefined ? entry.size : toNumber(length, entry.size),
        sections: sectionName && parsed ? (parsed.sections || []).filter((s) => s.name === sectionName) : null,
        imageBase: parsed ? parsed.optionalHeader.imageBase || 0 : 0,
      });
      return jsonText({
        file: entry.file,
        pattern,
        // parsePattern keeps wildcards as 0 bytes plus a mask, so render from the mask.
        signature: compiled.bytes
          .map((b, i) => (compiled.mask[i] ? b.toString(16).padStart(2, '0') : '??'))
          .join(' '),
        patternLength: compiled.bytes.length,
        hits: hits.length,
        matches: hits,
      });
    }
  );

  add(
    'entropy_scan',
    'Sliding-window Shannon entropy over a file: hot blocks (packed / encrypted / compressed), average and overall entropy',
    Object.assign({}, fileArg, {
      window: z.number().optional().describe('Window size (default 0x1000)'),
      step: z.number().optional().describe('Step (default = window)'),
      threshold: z.number().optional().describe('Hot-block threshold (default 7.0)'),
      offset: z.number().optional().describe('Start file offset'),
      length: z.number().optional().describe('Window length from offset'),
    }),
    async ({ path: p, window, step, threshold, offset, length }) => {
      const entry = loadFile(p);
      return jsonText(
        pe.entropyScan(entry.buf, {
          window: toNumber(window, 0x1000) || 0x1000,
          step: toNumber(step, 0x1000) || 0x1000,
          threshold: threshold === undefined ? 7.0 : toNumber(threshold, 7),
          offset: toNumber(offset, 0),
          length: length === undefined ? entry.size : toNumber(length, entry.size),
        })
      );
    }
  );

  add(
    'hexdump_file',
    'Hexdump a file region, a section, or a runtime-style address; returns plain text 16-byte rows',
    Object.assign({}, fileArg, {
      offset: z.number().optional().describe('File offset (default 0)'),
      length: z.number().optional().describe('Bytes to dump (default 256, max 0x4000)'),
      sectionName: z.string().optional().describe('Dump a whole section (or from its start)'),
      address: z.union([z.number(), z.string()]).optional().describe('Virtual address / RVA (0x.. or decimal); translated through the section table'),
    }),
    async ({ path: p, offset, length, sectionName, address }) => {
      const entry = loadFile(p);
      let start = toNumber(offset, 0);
      let count = Math.min(toNumber(length, 256) || 256, 0x4000);
      let parsed = null;
      try {
        parsed = requirePE(p);
      } catch {
        /* raw blob */
      }
      if (address !== undefined && parsed) {
        let rva = toNumber(address, 0);
        const base = parsed.optionalHeader.imageBase || 0;
        if (base && rva >= base) rva -= base;
        const off = pe.rvaToOffset(parsed.sections, rva);
        if (off === null || off === undefined) throw new Error(`Address 0x${rva.toString(16)} (RVA) is not backed by any section`);
        start = off;
      } else if (sectionName && parsed) {
        const sec = (parsed.sections || []).find((s) => s.name === sectionName);
        if (!sec) throw new Error(`No section named ${sectionName}`);
        start = sec.pointerToRawData;
        if (length === undefined) count = Math.min(sec.sizeOfRawData, 0x4000);
      }
      return rawText(pe.hexdump(entry.buf, start, count));
    }
  );

  add(
    'pe_address',
    'Translate between file offset / RVA / virtual address and identify the owning section + nearest export symbol',
    Object.assign({}, fileArg, {
      value: z.union([z.number(), z.string()]).describe('Offset, RVA or VA (0x-prefixed hex or decimal); pass it as a number or string'),
      kind: z.enum(['auto', 'offset', 'rva', 'va']).optional().describe('How to interpret value (default "auto")'),
    }),
    async ({ path: p, value, kind }) => {
      const parsed = requirePE(p);
      const oh = parsed.optionalHeader;
      const base = oh.imageBase || 0;
      const raw = toNumber(value, NaN);
      if (!Number.isFinite(raw)) throw new Error(`Cannot parse value: ${value}`);
      const mode = kind || 'auto';
      let rva;
      if (mode === 'offset') {
        const sec = (parsed.sections || []).find((s) => raw >= s.pointerToRawData && raw < s.pointerToRawData + Math.max(s.sizeOfRawData, 1));
        if (!sec) throw new Error(`File offset 0x${raw.toString(16)} is outside every section`);
        rva = sec.virtualAddress + (raw - sec.pointerToRawData);
      } else if (mode === 'rva') rva = raw;
      else if (mode === 'va') rva = raw - base;
      else rva = raw >= base && base ? raw - base : raw;

      const off = pe.rvaToOffset(parsed.sections, rva);
      const section = (parsed.sections || []).find((s) => rva >= s.virtualAddress && rva < s.virtualAddress + Math.max(s.virtualSize, s.sizeOfRawData));
      let nearest = null;
      const entries = parsed.exports && parsed.exports.entries ? parsed.exports.entries : [];
      for (const e of entries) {
        const erva = toNumber(e.rva, NaN);
        if (!Number.isFinite(erva) || erva > rva) continue;
        if (!nearest || erva > toNumber(nearest.rva, 0)) nearest = e;
      }
      return jsonText({
        file: parsed.path,
        input: raw,
        interpretedAs: mode,
        rva: `0x${rva.toString(16)}`,
        virtualAddress: `0x${(rva + base).toString(16)}`,
        fileOffset: off === null || off === undefined ? null : `0x${off.toString(16)}`,
        section: section ? { name: section.name, va: section.virtualAddressHex, rawSize: section.sizeOfRawData, flags: section.characteristicsNames } : null,
        nearestExport: nearest ? { name: nearest.name, rva: nearest.rva, delta: rva - toNumber(nearest.rva, 0) } : null,
      });
    }
  );

  add(
    'pe_compare',
    'Structural diff of two PE files: hashes, imphash, sections, import DLL/function sets, exports, directories, version info — for spotting repacked / rebranded binaries',
    {
      left: z.string().describe('Absolute path of first PE'),
      right: z.string().describe('Absolute path of second PE'),
    },
    async ({ left, right }) => {
      const a = requirePE(left);
      const b = requirePE(right);
      const setDiff = (x, y) => {
        const sx = new Set(x);
        const sy = new Set(y);
        return { onlyInLeft: [...sx].filter((v) => !sy.has(v)), onlyInRight: [...sy].filter((v) => !sx.has(v)), shared: [...sx].filter((v) => sy.has(v)).length };
      };
      const impFns = (p) => (p.imports && p.imports.functions ? p.imports.functions.map((f) => `${String(f.dll).toLowerCase()}!${f.ordinal ? `ordinal#${f.ordinal}` : String(f.name).toLowerCase()}`) : []);
      return jsonText({
        left: { file: a.path, size: a.size, sha256: a.hashes.sha256, imphash: a.imphash },
        right: { file: b.path, size: b.size, sha256: b.hashes.sha256, imphash: b.imphash },
        identical: a.hashes.sha256 === b.hashes.sha256,
        sameImphash: !!a.imphash && a.imphash === b.imphash,
        machine: { left: a.fileHeader.machineName, right: b.fileHeader.machineName },
        subsystem: { left: a.optionalHeader.subsystemName, right: b.optionalHeader.subsystemName },
        sections: { left: (a.sections || []).map((s) => s.name), right: (b.sections || []).map((s) => s.name), ...setDiff((a.sections || []).map((s) => s.name), (b.sections || []).map((s) => s.name)) },
        importDlls: setDiff((a.imports?.modules || []).map((m) => m.dll.toLowerCase()), (b.imports?.modules || []).map((m) => m.dll.toLowerCase())),
        importFunctions: setDiff(impFns(a), impFns(b)),
        exports: setDiff((a.exports?.entries || []).map((e) => e.name || ''), (b.exports?.entries || []).map((e) => e.name || '')),
        directories: setDiff((a.dataDirectories || []).filter((d) => d.present).map((d) => d.name), (b.dataDirectories || []).filter((d) => d.present).map((d) => d.name)),
        mitigations: {
          left: a.optionalHeader.dllCharacteristicsNames,
          right: b.optionalHeader.dllCharacteristicsNames,
          ...setDiff(a.optionalHeader.dllCharacteristicsNames || [], b.optionalHeader.dllCharacteristicsNames || []),
        },
        versionInfo: {
          left: a.versionInfo ? a.versionInfo.keys : null,
          right: b.versionInfo ? b.versionInfo.keys : null,
          differingKeys: a.versionInfo && b.versionInfo ? Object.keys({ ...a.versionInfo.keys, ...b.versionInfo.keys }).filter((k) => (a.versionInfo.keys[k] || '') !== (b.versionInfo.keys[k] || '')) : null,
        },
        toolchain: { left: a.detected, right: b.detected },
      });
    }
  );

  add(
    'pe_reference_tables',
    'Look up the constant tables the parser uses (MACHINE_TYPES, SUBSYSTEMS, FILE/SECTION/DLL characteristics, DATA_DIRECTORY_NAMES, RT_NAME, PACKER_MARKERS) so tool output can be decoded without external headers',
    { table: z.string().optional().describe('One table name; omit for all tables') },
    async ({ table }) => {
      const all = {
        MACHINE_TYPES: pe.MACHINE_TYPES,
        SUBSYSTEMS: pe.SUBSYSTEMS,
        FILE_CHARACTERISTICS: pe.FILE_CHARACTERISTICS,
        SECTION_CHARACTERISTICS: pe.SECTION_CHARACTERISTICS,
        DLL_CHARACTERISTICS: pe.DLL_CHARACTERISTICS,
        DATA_DIRECTORY_NAMES: pe.DATA_DIRECTORY_NAMES,
        RESOURCE_TYPES: pe.RESOURCE_TYPES,
        RT_NAME: pe.RT_NAME,
        PACKER_MARKERS: pe.PACKER_MARKERS,
      };
      if (table) {
        const key = String(table).toUpperCase();
        if (!(key in all)) throw new Error(`Unknown table "${table}". Available: ${Object.keys(all).join(', ')}`);
        return jsonText({ table: key, value: all[key] });
      }
      return jsonText(all);
    }
  );

  return { registered, overview, loadPE, requirePE };
}

module.exports = { registerStaticTools, overview, MAX_FILE };
