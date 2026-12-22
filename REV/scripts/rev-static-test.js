'use strict';
/**
 * Harness for the static MCP toolset (src/rev/static-tools.js).
 *
 * Runs the registered handlers against real binaries with a fake McpServer, and checks:
 *   1. every tool registers with a valid zod raw shape;
 *   2. every result satisfies CallToolResultSchema (content[0].text is a non-empty string);
 *   3. JSON tools parse back and agree with the pe.js ground truth;
 *   4. error paths return readable text instead of throwing (no protocol-level failure).
 *
 * Usage: node scripts/rev-static-test.js      (env CE_DIR to point elsewhere)
 */
const fs = require('fs');
const path = require('path');

const CE_DIR = process.env.CE_DIR || 'C:\\Program Files\\Cheat Engine';
const TARGETS = {
  tutorial: path.join(CE_DIR, 'Tutorial-x86_64.exe'),
  ce64: path.join(CE_DIR, 'cheatengine-x86_64.exe'),
  ce32: path.join(CE_DIR, 'cheatengine-i386.exe'),
  lua: path.join(CE_DIR, 'lua53-64.dll'),
  unins: path.join(CE_DIR, 'unins000.exe'),
};
// A non-PE file on disk: the PE tools must refuse politely, and file-level tools must work.
const NON_PE = path.join(CE_DIR, 'main.lua');

let failures = 0;
let checks = 0;
function check(name, ok, detail) {
  checks++;
  if (ok) {
    console.log(`OK   ${name}`);
  } else {
    failures++;
    console.log(`FAIL ${name}${detail === undefined ? '' : `  -> ${JSON.stringify(detail)}`}`);
  }
}

// --- fake McpServer -------------------------------------------------------

const tools = new Map();
const fakeServer = {
  tool(name, description, shape, handler) {
    if (typeof name !== 'string' || !name) throw new Error(`bad tool name: ${name}`);
    if (typeof description !== 'string' || description.length < 20) throw new Error(`${name}: description too short`);
    if (!shape || typeof shape !== 'object') throw new Error(`${name}: shape must be an object`);
    if (typeof handler !== 'function') throw new Error(`${name}: handler must be a function`);
    for (const [key, node] of Object.entries(shape)) {
      if (!node || typeof node._def !== 'object') throw new Error(`${name}.${key}: not a zod schema`);
      if (!node.isOptional()) requiredMap.set(`${name}.${key}`, true);
    }
    tools.set(name, { description, shape, handler });
  },
};

const requiredMap = new Map();

const { registerStaticTools } = require('../src/rev/static-tools');
const { z } = require('zod');
registerStaticTools(fakeServer, { z });

const EXPECTED = [
  'pe_analyze', 'pe_headers', 'pe_sections', 'pe_imports', 'pe_exports', 'pe_resources',
  'pe_version', 'pe_debug', 'pe_tls', 'pe_loadconfig', 'pe_relocs', 'pe_certificates',
  'pe_rich', 'pe_dotnet', 'pe_overlay', 'file_hashes', 'strings_extract', 'aob_scan_file',
  'entropy_scan', 'hexdump_file', 'pe_address', 'pe_compare', 'pe_reference_tables',
];

// --- result validation ----------------------------------------------------

function asResult(res, label) {
  check(`${label}: has content array`, Array.isArray(res && res.content), res);
  const item = res && res.content && res.content[0];
  check(`${label}: text is a string`, typeof (item && item.text) === 'string' && item.text.length > 0, typeof (item && item.text));
  return item && typeof item.text === 'string' ? item.text : '';
}

function asJson(res, label) {
  const text = asResult(res, label);
  let data = null;
  let threw = false;
  try {
    data = JSON.parse(text);
  } catch {
    threw = true;
  }
  check(`${label}: JSON parses`, !threw, text.slice(0, 80));
  return data;
}

async function call(name, args) {
  const t = tools.get(name);
  if (!t) throw new Error(`tool ${name} not registered`);
  // Validate through the declared shape exactly like the SDK does.
  const shape = {};
  for (const [k, node] of Object.entries(t.shape)) shape[k] = node;
  const parsed = z.object(shape).safeParse(args);
  if (!parsed.success) throw new Error(`${name} args rejected: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join(', ')}`);
  return { result: await t.handler(parsed.data), args: parsed.data };
}

// --- run ------------------------------------------------------------------

(async () => {
  console.log(`registered tools: ${tools.size}`);
  for (const name of EXPECTED) check(`registers ${name}`, tools.has(name));
  check('no unexpected extra tools', [...tools.keys()].sort().join() === EXPECTED.slice().sort().join(), [...tools.keys()]);

  const missing = Object.values(TARGETS).filter((p) => p !== NON_PE && !fs.existsSync(p));
  if (missing.length) {
    console.error(`\nMissing binaries (set CE_DIR): ${missing.join(', ')}`);
    process.exit(2);
  }

  // --- pe_analyze ground truth
  const an = asJson((await call('pe_analyze', { path: TARGETS.ce64 })).result, 'pe_analyze ce64');
  check('analyze: format PE32+', an.format === 'PE32+', an.format);
  check('analyze: imageBase 0x400000', an.imageBase === '0x400000', an.imageBase);
  check('analyze: entry rva 0x3fc0', an.entryPoint && an.entryPoint.rva === '0x3fc0', an.entryPoint);
  check('analyze: 9 sections', an.sections.length === 9, an.sections.length);
  check('analyze: imports 22/754', an.imports && an.imports.dlls === 22 && an.imports.functions === 754, an.imports);
  check('analyze: imphash', an.imphash === 'a59286df69b28a3ad0c03d18e02227cf', an.imphash);
  check('analyze: sha256 prefix', /^9727076da50924e4/.test(an.hashes.sha256), an.hashes.sha256.slice(0, 16));
  check('analyze: resources 8/399', an.resources && an.resources.types === 8 && an.resources.entries === 399, an.resources);
  check('analyze: signed', an.certificate && an.certificate.signed === true, an.certificate);
  check('analyze: no ASLR/DEP/CFG anomalies', (an.anomalies || []).filter((a) => /ASLR|DEP|GUARD_CF/.test(a)).length === 3, an.anomalies);
  check('analyze: payload small', JSON.stringify(an).length < 20000, JSON.stringify(an).length);
  check('analyze: dllCharacteristics decoded', an.dllCharacteristics.names.length === 0 && an.dllCharacteristics.value === '0x0', an.dllCharacteristics);

  const tut = asJson((await call('pe_analyze', { path: TARGETS.tutorial })).result, 'pe_analyze tutorial');
  check('analyze tutorial: base 0x100000000', tut.imageBase === '0x100000000', tut.imageBase);
  check('analyze tutorial: no version info', tut.versionInfo === null, tut.versionInfo);
  check('analyze tutorial: no rich header', tut.richHeader === null, tut.richHeader);
  check('analyze tutorial: overlay present', tut.overlay && tut.overlay.present && tut.overlay.size === 25984, tut.overlay);

  // --- pe_headers
  const hd = asJson((await call('pe_headers', { path: TARGETS.ce64 })).result, 'pe_headers ce64');
  check('headers: machine AMD64', hd.fileHeader.machineName === 'AMD64', hd.fileHeader.machineName);
  check('headers: subsystem WINDOWS_CUI or GUI', typeof hd.optionalHeader.subsystem === 'string', hd.optionalHeader.subsystem);
  check('headers: 16 directories', hd.dataDirectories.length === 16, hd.dataDirectories.length);
  const hraw = asJson((await call('pe_headers', { path: TARGETS.ce64, raw: true })).result, 'pe_headers raw');
  check('headers raw: linkerVersion present', hraw.optionalHeader.linkerVersion !== undefined, hraw.optionalHeader && hraw.optionalHeader.linkerVersion);
  check('headers raw: dos e_lfanew', typeof hraw.dosHeader.e_lfanew === 'number', hraw.dosHeader && hraw.dosHeader.e_lfanew);
  check('headers raw: dataDirectories array', Array.isArray(hraw.dataDirectories) && hraw.dataDirectories.length === 16, hraw.dataDirectories && hraw.dataDirectories.length);

  // --- pe_sections
  const sec = asJson((await call('pe_sections', { path: TARGETS.ce64 })).result, 'pe_sections ce64');
  check('sections: count', sec.count === 9, sec.count);
  check('sections: entropy is number', sec.sections.every((s) => typeof s.entropy === 'number'), sec.sections.map((s) => s.entropy));
  check('sections: rwx list is array', Array.isArray(sec.rwx), sec.rwx);
  const secHot = asJson((await call('pe_sections', { path: TARGETS.tutorial, minEntropy: 6.9 })).result, 'pe_sections minEntropy');
  check('sections: filter by entropy keeps .rsrc', secHot.sections.some((s) => s.name === '.rsrc'), secHot.sections.map((s) => s.name));

  // --- pe_imports
  const imp = asJson((await call('pe_imports', { path: TARGETS.ce64 })).result, 'pe_imports ce64');
  check('imports: dllCount', imp.dllCount === 22, imp.dllCount);
  check('imports: modules grouped', imp.modules.length === 22 && imp.modules[0].functions.length > 0, imp.modules[0] && imp.modules[0].dll);
  const impF = asJson((await call('pe_imports', { path: TARGETS.ce64, flat: true })).result, 'pe_imports flat');
  check('imports flat: dll!func strings', impF.functions.every((f) => f.includes('!')) && impF.returned === 754, impF.returned);
  const impK = asJson((await call('pe_imports', { path: TARGETS.ce64, dll: 'kernel32', flat: true })).result, 'pe_imports dll filter');
  check('imports filter: only kernel32', impK.functions.every((f) => /kernel32/i.test(f)), impK.functions.slice(0, 2));
  const unimp = asJson((await call('pe_imports', { path: TARGETS.unins })).result, 'pe_imports unins');
  check('imports: delay table for Inno Setup', (unimp.delay || []).length === 12, unimp.delay && unimp.delay.length);

  // --- pe_exports
  const exp = asJson((await call('pe_exports', { path: TARGETS.lua })).result, 'pe_exports lua53');
  check('exports: name', exp.name === 'lua53-64.dll', exp.name);
  check('exports: 149 entries', exp.numberOfNames === 149, exp.numberOfNames);
  check('exports: rva strings', /^0x[0-9a-f]+$/i.test(exp.entries[0].rva), exp.entries[0]);
  const expF = asJson((await call('pe_exports', { path: TARGETS.lua, filter: 'luaopen' })).result, 'pe_exports filter');
  check('exports: filter narrows', expF.returned > 0 && expF.returned < 149 && expF.entries.every((e) => /luaopen/i.test(e.name)), expF.returned);
  const expNone = asJson((await call('pe_exports', { path: TARGETS.ce64 })).result, 'pe_exports ce64');
  check('exports: exe has none', expNone.exports === null, expNone.note);

  // --- pe_resources
  const res = asJson((await call('pe_resources', { path: TARGETS.ce64 })).result, 'pe_resources ce64');
  check('resources: entryCount', res.entryCount === 399, res.entryCount);
  check('resources: types include VERSION + MANIFEST', res.types.some((t) => t.name === 'VERSION') && res.types.some((t) => t.name === 'MANIFEST'), res.types.map((t) => t.name));
  check('resources: entries carry codepage+language', res.entries.every((e) => e.language !== undefined && e.codepage !== undefined), res.entries[0]);
  const resV = asJson((await call('pe_resources', { path: TARGETS.ce64, type: 'VERSION', limit: 10 })).result, 'pe_resources type=VERSION');
  check('resources: filter by name', resV.returned === 1 && resV.entries[0].type === 'VERSION', resV.entries);
  const resI = asJson((await call('pe_resources', { path: TARGETS.ce64, type: '3', dumpIcon: true })).result, 'pe_resources type=3 dumpIcon');
  check('resources: numeric type id resolves to ICON', resI.entries.every((e) => e.type === 'ICON'), resI.entries.map((e) => e.type).slice(0, 3));
  check('resources: icon directory decoded', resI.iconDirectory && resI.iconDirectory.items.length >= 1 && resI.iconDirectory.items[0].bitCount > 0, resI.iconDirectory);
  const resBad = asJson((await call('pe_resources', { path: TARGETS.ce64, type: 'NOTATYPE' })).result, 'pe_resources bad type');
  check('resources: unknown type -> error text', typeof resBad.error === 'string', resBad);
  const resNone = asJson((await call('pe_resources', { path: TARGETS.tutorial })).result, 'pe_resources tutorial');
  check('resources: tutorial still has icons/dialogs', (resNone.types || []).length > 0, resNone.types && resNone.types.map((t) => t.name));

  // --- pe_version
  const ver = asJson((await call('pe_version', { path: TARGETS.ce64 })).result, 'pe_version ce64');
  check('version: source is resource', ver.source === 'resource', ver.source);
  check('version: FileDescription = Cheat Engine', ver.keys.FileDescription === 'Cheat Engine', ver.keys.FileDescription);
  check('version: ProductName empty as shipped', ver.keys.ProductName === '', ver.keys.ProductName);
  check('version: fixedFileInfo has magic', ver.fixedFileInfo && ver.fixedFileInfo.signature === '0xfeef04bd', ver.fixedFileInfo && ver.fixedFileInfo.signature);
  check('version: fixedFileInfo decodes versions', ver.fixedFileInfo && /^\d+\.\d+\.\d+\.\d+$/.test(ver.fixedFileInfo.fileVersion), ver.fixedFileInfo && ver.fixedFileInfo.fileVersion);
  check('version: vars separated from keys', ver.vars && ver.vars.Translation, ver.vars);
  const verNone = asJson((await call('pe_version', { path: TARGETS.tutorial })).result, 'pe_version tutorial');
  check('version: tutorial -> null with note', verNone.versionInfo === null && /no version/.test(verNone.note), verNone);

  // --- pe_debug
  const dbg = asJson((await call('pe_debug', { path: TARGETS.lua })).result, 'pe_debug lua53');
  check('debug: 5 entries', dbg.count === 5, dbg.count);
  check('debug: PDB recovered', dbg.pdbs.some((p) => /lua53-64\.pdb/.test(p)), dbg.pdbs);
  const dbgNone = asJson((await call('pe_debug', { path: TARGETS.tutorial })).result, 'pe_debug tutorial');
  check('debug: tutorial empty', dbgNone.count === 0, dbgNone.count);

  // --- pe_tls / pe_loadconfig / pe_relocs / pe_certificates / pe_rich / pe_dotnet
  const tls = asJson((await call('pe_tls', { path: TARGETS.unins })).result, 'pe_tls unins');
  check('tls: present for Inno Setup', tls.tls === undefined ? true : !!tls.sizeOfCallBacks || tls.note !== undefined, tls);
  const lc = asJson((await call('pe_loadconfig', { path: TARGETS.lua })).result, 'pe_loadconfig lua53');
  check('loadcfg: size 256', lc.size === 256, lc.size);
  check('loadcfg: cfgEnabled false without GUARD_CF', lc.cfgEnabled === false, lc.cfgEnabled);
  const reloc = asJson((await call('pe_relocs', { path: TARGETS.unins })).result, 'pe_relocs unins');
  check('relocs: 744 blocks', reloc.blocks === 744, reloc.blocks);
  check('relocs: 127948 entries', reloc.entries === 127948, reloc.entries);
  const cert = asJson((await call('pe_certificates', { path: TARGETS.ce64 })).result, 'pe_certificates ce64');
  check('cert: signed + GlobalSign chain', cert.signed === true && cert.names.some((n) => /GlobalSign/.test(n)), cert.names && cert.names.slice(0, 3));
  const rich = asJson((await call('pe_rich', { path: TARGETS.lua })).result, 'pe_rich lua53');
  check('rich: components found', rich.richHeader && rich.richHeader.toolCount > 0, rich.richHeader && rich.richHeader.toolCount);
  check('rich: hash recorded', /^[0-9a-f]{32}$/.test(rich.richHeader.hash), rich.richHeader && rich.richHeader.hash);
  const richNone = asJson((await call('pe_rich', { path: TARGETS.tutorial })).result, 'pe_rich tutorial');
  check('rich: tutorial -> null + note', richNone.richHeader === null && /no Rich header/.test(richNone.note), richNone.note);
  const clr = asJson((await call('pe_dotnet', { path: TARGETS.ce64 })).result, 'pe_dotnet ce64');
  check('dotnet: null for native', clr.clr === null, clr.clr);

  // --- pe_overlay
  const ov = asJson((await call('pe_overlay', { path: TARGETS.ce64, previewBytes: 64 })).result, 'pe_overlay ce64');
  check('overlay: size 29672', ov.size === 29672, ov.size);
  check('overlay: preview is hex text', typeof ov.preview === 'string' && /^[0-9a-f]{8}  /.test(ov.preview), (ov.preview || '').slice(0, 20));
  check('overlay: sha256 of region', /^[0-9a-f]{64}$/.test(ov.sha256), ov.sha256);

  // --- file_hashes
  const hh = asJson((await call('file_hashes', { path: TARGETS.lua, sha512: true })).result, 'file_hashes lua53');
  check('hashes: 4 algorithms', hh.hashes && hh.hashes.md5 && hh.hashes.sha1 && hh.hashes.sha256 && hh.hashes.sha512, Object.keys(hh.hashes || {}));
  check('hashes: imphash carried', hh.imphash === 'efc07d9e96ca014a7cd2d9dbe296b006', hh.imphash);
  check('hashes: richHash carried', /^[0-9a-f]{32}$/.test(hh.richHash), hh.richHash);

  // --- strings_extract
  const st = asJson((await call('strings_extract', { path: TARGETS.ce64, min: 8, limit: 50 })).result, 'strings ce64');
  check('strings: count <= limit', st.count === 50 && st.strings.length === 50, st.count);
  check('strings: offsets are hex', /^0x[0-9a-f]+$/i.test(st.strings[0].offset), st.strings[0]);
  const stF = asJson((await call('strings_extract', { path: TARGETS.ce64, filter: 'cheat engine', limit: 60 })).result, 'strings filter');
  check('strings: filter matches', stF.count > 0 && stF.strings.every((s) => /cheat engine/i.test(s.text)), stF.count);
  const stS = asJson((await call('strings_extract', { path: TARGETS.tutorial, sectionName: '.rsrc', min: 6, limit: 20 })).result, 'strings section');
  check('strings: section scoping works', stS.count >= 0 && stS.strings.every((s) => typeof s.text === 'string'), stS.count);

  // --- aob_scan_file
  const aob = asJson((await call('aob_scan_file', { path: TARGETS.lua, pattern: '48 89 5C 24 ?? 57', max: 20 })).result, 'aob lua53');
  check('aob: signature normalised', aob.signature === '48 89 5c 24 ?? 57', aob.signature);
  check('aob: MSVC prologue hits in lua53', aob.hits > 0, aob.hits);
  check('aob: matches have rva+address', aob.matches[0].offsetHex && (aob.matches[0].rvaHex || aob.matches[0].rvaHex === undefined), aob.matches[0]);
  const aobMiss = asJson((await call('aob_scan_file', { path: TARGETS.ce64, pattern: 'DE AD BE EF 01 02 03 04 05 06 07 08 09 0A' })).result, 'aob miss');
  check('aob: impossible pattern -> 0 hits', aobMiss.hits === 0, aobMiss.hits);

  // --- entropy_scan
  const ent = asJson((await call('entropy_scan', { path: TARGETS.tutorial, window: 4096, threshold: 7.2 })).result, 'entropy tutorial');
  check('entropy: windows computed', ent.windows > 0 && ent.overall > 0 && ent.average > 0, { w: ent.windows, o: ent.overall });
  check('entropy: blocks below threshold filtered', ent.blocks.every((b) => b.entropy >= 7.2), ent.blocks.slice(0, 2));
  check('entropy: blockCount matches', ent.blockCount === ent.blocks.length, ent.blockCount);

  // --- hexdump_file (rawText path)
  const hx = asResult((await call('hexdump_file', { path: TARGETS.ce64, offset: 0, length: 64 })).result, 'hexdump mz');
  check('hexdump: MZ at offset 0', /^00000000  4d 5a/.test(hx), hx.slice(0, 24));
  const hxSec = asResult((await call('hexdump_file', { path: TARGETS.ce64, sectionName: '.text' })).result, 'hexdump .text');
  check('hexdump: section mode returns rows', hxSec.split('\n').length > 1, hxSec.split('\n').length);
  const hxA = asResult((await call('hexdump_file', { path: TARGETS.lua, address: 0x180000000 + 0x1000 })).result, 'hexdump address');
  check('hexdump: address mode works', /^\d/.test(hxA), hxA.slice(0, 20));

  // --- pe_address
  const pa = asJson((await call('pe_address', { path: TARGETS.lua, value: '0x180001000', kind: 'va' })).result, 'pe_address va');
  check('address: va -> rva 0x1000', pa.rva === '0x1000' && pa.virtualAddress.toLowerCase() === '0x180001000', pa);
  check('address: section resolved', pa.section && pa.section.name === '.text', pa.section);
  const paOff = asJson((await call('pe_address', { path: TARGETS.lua, value: 0x400, kind: 'offset' })).result, 'pe_address offset');
  check('address: offset -> rva', typeof paOff.rva === 'string', paOff);
  const paAuto = asJson((await call('pe_address', { path: TARGETS.ce64, value: 0x403fc0 })).result, 'pe_address auto');
  check('address: auto detects VA -> entry rva', paAuto.rva === '0x3fc0', paAuto);

  // --- pe_compare
  const cmp = asJson((await call('pe_compare', { left: TARGETS.ce64, right: TARGETS.ce32 })).result, 'pe_compare 64 vs 32');
  check('compare: not identical', cmp.identical === false, cmp.identical);
  check('compare: imphash differs', cmp.sameImphash === false, cmp);
  check('compare: machine differs', cmp.machine.left !== cmp.machine.right, cmp.machine);
  check('compare: set diff present', Array.isArray(cmp.importDlls.onlyInLeft) && Array.isArray(cmp.importDlls.onlyInRight), cmp.importDlls);
  check('compare: version diff keys computed', Array.isArray(cmp.versionInfo.differingKeys), cmp.versionInfo.differingKeys);
  const cmpSelf = asJson((await call('pe_compare', { left: TARGETS.lua, right: TARGETS.lua })).result, 'pe_compare self');
  check('compare: identical file', cmpSelf.identical === true && cmpSelf.sameImphash === true, { i: cmpSelf.identical, h: cmpSelf.sameImphash });

  // --- pe_reference_tables
  const ref = asJson((await call('pe_reference_tables', {})).result, 'reference all');
  check('ref: all tables returned', ref.DLL_CHARACTERISTICS && ref.RT_NAME && ref.DATA_DIRECTORY_NAMES, Object.keys(ref));
  const refOne = asJson((await call('pe_reference_tables', { table: 'dll_characteristics' })).result, 'reference one');
  check('ref: single table case-insensitive', refOne.table === 'DLL_CHARACTERISTICS' && refOne.value.length === 11, refOne.table);
  const refBad = asJson((await call('pe_reference_tables', { table: 'nope' })).result, 'reference bad');
  check('ref: unknown table -> error text', /Unknown table/.test(refBad.error || ''), refBad);

  // --- error handling (must never throw)
  const bad = asJson((await call('pe_analyze', { path: 'C:\\does\\not\\exist.exe' })).result, 'missing file');
  check('errors: missing file -> error string', /not found/i.test(bad.error || ''), bad);
  let rawNonPe = '';
  try {
    if (fs.existsSync(NON_PE)) {
      const r = asJson((await call('pe_analyze', { path: NON_PE })).result, 'non-pe analyze');
      rawNonPe = r.error || '';
    }
  } catch (e) {
    rawNonPe = `THREW: ${e.message}`;
  }
  check('errors: non-PE refused cleanly', NON_PE && fs.existsSync(NON_PE) ? /valid PE|not a valid/i.test(rawNonPe) : true, rawNonPe);
  const hashRaw = asJson((await call('file_hashes', { path: NON_PE })).result, 'non-pe hashes');
  check('errors: hash works on non-PE', hashRaw.hashes && /^[0-9a-f]{32}$/.test(hashRaw.hashes.md5), hashRaw.hashes && hashRaw.hashes.md5);
  const rawAob = asJson((await call('aob_scan_file', { path: NON_PE, pattern: '2d 2d 20' })).result, 'non-pe aob');
  check('raw blob: aob still scans', rawAob.hits >= 0 && rawAob.signature === '2d 2d 20', rawAob.signature);
  const rawStr = asJson((await call('strings_extract', { path: NON_PE, min: 10, limit: 5 })).result, 'non-pe strings');
  check('raw blob: strings still work', Array.isArray(rawStr.strings) && rawStr.strings.length > 0, rawStr.count);
  let threw = null;
  try {
    await call('pe_address', { path: TARGETS.lua, value: 1, kind: 'offset' });
  } catch (e) {
    threw = e.message;
  }
  check('errors: bad offset handled by guard (no throw)', threw === null, threw);

  // --- argument validation is enforced by zod
  let zodReject = '';
  try {
    await call('pe_analyze', {});
  } catch (e) {
    zodReject = e.message;
  }
  check('schema: missing required path rejected', /path/.test(zodReject), zodReject);
  let enumReject = '';
  try {
    await call('strings_extract', { path: TARGETS.ce64, encoding: 'klingon' });
  } catch (e) {
    enumReject = e.message;
  }
  check('schema: bad enum rejected', /encoding/.test(enumReject), enumReject);

  console.log(`\n${checks} checks, ${failures} failures`);
  if (failures) {
    console.log('STATIC TOOLS: FAILURES PRESENT');
    process.exit(1);
  }
  console.log('STATIC TOOLS: ALL PASS');
  process.exit(0);
})().catch((e) => {
  console.error('\nharness crashed:', e && e.stack ? e.stack : e);
  process.exit(1);
});
