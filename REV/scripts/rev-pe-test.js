'use strict';
/**
 * Sanity test for src/rev/pe.js against real binaries.
 * Run: node scripts/rev-pe-test.js
 */
const fs = require('fs');
const path = require('path');
const pe = require('../src/rev/pe.js');
const { parsePE, findStrings, parsePattern, searchPattern, entropyScan, hexdump, rvaToOffset } = pe;

const CE_DIR = process.env.CE_DIR || 'C:\\Program Files\\Cheat Engine';

const TARGETS = [
  { file: path.join(CE_DIR, 'Tutorial-x86_64.exe'), expect64: true, expectDll: false },
  { file: path.join(CE_DIR, 'cheatengine-x86_64.exe'), expect64: true, expectDll: false },
  { file: path.join(CE_DIR, 'cheatengine-i386.exe'), expect64: false, expectDll: false },
  { file: path.join(CE_DIR, 'lua53-64.dll'), expect64: true, expectDll: true },
  { file: path.join(CE_DIR, 'unins000.exe'), expect64: false, expectDll: false },
];

let failures = 0;
const lines = [];
function check(label, ok, detail) {
  if (!ok) failures++;
  lines.push(`  ${ok ? 'OK  ' : 'FAIL'} ${label}${detail !== undefined ? ` -> ${detail}` : ''}`);
}
const N = (v) => (v === null || v === undefined ? 'null' : v);

// --- static table integrity (winnt.h) ---
// A shifted bit here silently mislabels ASLR/DEP/CFG for every binary, so pin it.
const WINNT_DLL_CHARS = {
  0x0020: 'HIGH_ENTROPY_VA',
  0x0040: 'DYNAMIC_BASE',
  0x0080: 'FORCE_INTEGRITY',
  0x0100: 'NX_COMPAT',
  0x0200: 'NO_ISOLATION',
  0x0400: 'NO_SEH',
  0x0800: 'NO_BIND',
  0x1000: 'APPCONTAINER',
  0x2000: 'WDM_DRIVER',
  0x4000: 'GUARD_CF',
  0x8000: 'TERMINAL_SERVER_AWARE',
};
for (const [bit, name] of Object.entries(WINNT_DLL_CHARS)) {
  const hit = pe.DLL_CHARACTERISTICS.find(([b]) => b === Number(bit));
  check(`table: 0x${Number(bit).toString(16)} = ${name}`, !!hit && hit[1] === name, hit ? hit[1] : 'missing');
}
check('table: no extra DLL_CHARACTERISTICS entries', pe.DLL_CHARACTERISTICS.length === Object.keys(WINNT_DLL_CHARS).length, pe.DLL_CHARACTERISTICS.length);
check('table: RT VERSION = 16', pe.RT_NAME[16] === 'VERSION', pe.RT_NAME[16]);
check('table: RT_MANIFEST = 24', pe.RT_NAME[24] === 'MANIFEST', pe.RT_NAME[24]);
check('table: RT_ICON = 3', pe.RT_NAME[3] === 'ICON', pe.RT_NAME[3]);
check('table: DATA_DIRECTORY[4] = CERTIFICATE', pe.DATA_DIRECTORY_NAMES[4] === 'CERTIFICATE', pe.DATA_DIRECTORY_NAMES[4]);

for (const t of TARGETS) {
  console.log('\n=== ' + t.file);
  if (!fs.existsSync(t.file)) {
    console.log('  SKIP (not found)');
    continue;
  }
  const buf = fs.readFileSync(t.file);
  const p = parsePE(buf, { path: t.file });
  const oh = p.optionalHeader || {};
  const fh = p.fileHeader || {};
  const base = path.basename(t.file);

  console.log(`  valid=${p.valid} is64=${p.is64} machine=${fh.machineName} dll=${fh.isDLL} driver=${fh.isDriver}`);
  console.log(`  imageBase=${oh.imageBaseHex} entryRva=${oh.entryPointHex} entryVa=${oh.entryPointVa} subsystem=${oh.subsystemName}`);
  console.log(`  image=0x${(oh.sizeOfImage || 0).toString(16)} headers=${oh.sizeOfHeaders} checkSum=0x${(oh.checkSum || 0).toString(16)} fileAlign=${oh.fileAlignment} secAlign=${oh.sectionAlignment}`);
  console.log(`  stack=${oh.sizeOfStackReserve}/${oh.sizeOfStackCommit} heap=${oh.sizeOfHeapReserve}/${oh.sizeOfHeapCommit} loader=${oh.loaderFlags} numRva=${oh.numberOfRvaAndSizes}`);
  console.log(`  dllChar=${(oh.dllCharacteristicsNames || []).join(',') || '(none)'} [0x${(oh.dllCharacteristics || 0).toString(16)}]`);
  console.log(`  imports=${p.imports.dllCount}dll/${p.imports.functionCount}func delay=${p.imports.delay.length} exports=${p.exports ? p.exports.name + ':' + p.exports.numberOfNames : 'none'}`);
  console.log(`  resources=${p.resources ? p.resources.typeCount + 'types/' + p.resources.entryCount + 'entries' : 'none'} debug=${(p.debug || []).length} reloc=${p.relocations.blocks}/${p.relocations.entries}`);
  console.log(`  tls=${p.tls ? p.tls.callbackCount + 'cb' : 'none'} loadCfg=${p.loadConfig ? p.loadConfig.size : 'none'} clr=${p.clr ? 'yes' : 'no'}`);
  console.log(`  signed=${p.security ? p.security.signed : false} overlay=${p.overlay.size} rich=${p.richHeader ? p.richHeader.toolCount : 'none'} markers=${(p.packMarkers || []).join('/') || '-'}`);
  console.log(`  imphash=${p.imphash} sha256=${p.hashes.sha256.slice(0, 16)}..`);
  console.log(`  version=${p.versionInfo ? JSON.stringify(p.versionInfo.keys).slice(0, 200) : 'none'}`);
  console.log(`  detected=${(p.detected || []).join(', ') || '-'}`);
  console.log(`  anomalies(${(p.anomalies || []).length}): ${(p.anomalies || []).slice(0, 6).join(' | ')}`);
  for (const s of p.sections) {
    console.log(`    [${s.index}] ${String(s.name).padEnd(9)} va=0x${s.virtualAddress.toString(16).padStart(6, '0')} raw=${s.pointerToRawData} size=${s.sizeOfRawData} ent=${s.entropy}`);
  }
  for (const d of p.debug || []) {
    console.log(`    debug ${d.typeName} size=${d.sizeOfData} ${d.codeView ? `${d.codeView.signature || ''} pdb=${d.codeView.pdbPath || '-'} age=${N(d.codeView.age)}` : ''}`);
  }
  if (p.richHeader) {
    console.log(`    rich key=${p.richHeader.xorKey} hash=${p.richHeader.hash}`);
    for (const c of p.richHeader.components) console.log(`      id=${c.id}(${c.idName}) ver=${c.version} count=${c.count}`);
  }
  if (p.security && p.security.signed) {
    console.log(`    cert type=${p.security.certificateTypeName} len=${p.security.declaredLength} names=${(p.security.names || []).join(' ; ')}`);
    console.log(`    cert times=${(p.security.times || []).join(',')} trailing=${p.security.trailingAfterCert}`);
  }
  if (p.exports) {
    console.log('    exports sample: ' + p.exports.entries.slice(0, 8).map((e) => `${e.ordinal}:${e.name}`).join(', '));
  }
  if (p.resources) {
    console.log('    resource types: ' + p.resources.types.map((x) => `${x.name}x${x.count}`).join(', '));
  }
  if (p.errors.length) console.log('    errors: ' + p.errors.join(' | '));

  check(`${base}: valid`, p.valid === true, p.errors.join('|'));
  check(`${base}: bitness`, p.is64 === t.expect64, `is64=${p.is64}`);
  check(`${base}: isDLL flag`, !!fh.isDLL === t.expectDll, `isDLL=${fh.isDLL}`);
  check(`${base}: >=2 sections`, p.sections.length >= 2, p.sections.length);
  check(`${base}: .text exists`, p.sections.some((s) => s.name === '.text'), p.sections.map((s) => s.name).join(','));
  check(`${base}: no unresolved long name`, !p.sections.some((s) => /^\/\d+$/.test(s.name)), '');
  check(`${base}: entry != 0`, oh.addressOfEntryPoint > 0, oh.entryPointHex);
  check(`${base}: imageBase sane`, oh.imageBase >= 0x10000, oh.imageBaseHex);
  check(`${base}: sizeOfImage sane`, oh.sizeOfImage > 0x1000 && oh.sizeOfImage < 0x40000000, `0x${oh.sizeOfImage.toString(16)}`);
  check(`${base}: sizeOfHeaders sane`, oh.sizeOfHeaders >= 0x100 && oh.sizeOfHeaders <= 0x200000, oh.sizeOfHeaders);
  check(`${base}: fileAlignment power of 2`, (oh.fileAlignment & (oh.fileAlignment - 1)) === 0 && oh.fileAlignment >= 0x10, oh.fileAlignment);
  check(`${base}: numberOfRvaAndSizes 16`, oh.numberOfRvaAndSizes === 16, oh.numberOfRvaAndSizes);
  check(`${base}: subsystem resolved`, !!oh.subsystemName && oh.subsystem >= 2, `${oh.subsystem}/${oh.subsystemName}`);
  check(`${base}: imports found`, p.imports.dllCount >= 1 && p.imports.functionCount >= 1, `${p.imports.dllCount}/${p.imports.functionCount}`);
  check(`${base}: every section rva maps`, p.sections.filter((s) => s.sizeOfRawData > 0).every((s) => {
    const o = rvaToOffset(p.sections, s.virtualAddress + 1);
    return o === s.pointerToRawData + 1;
  }), '');
  check(`${base}: entry rva maps`, (() => {
    const s = p.sections.find((x) => oh.addressOfEntryPoint >= x.virtualAddress && oh.addressOfEntryPoint < x.virtualAddress + Math.max(x.virtualSize, 1));
    if (!s) return false;
    return rvaToOffset(p.sections, oh.addressOfEntryPoint) === s.pointerToRawData + (oh.addressOfEntryPoint - s.virtualAddress);
  })(), '');
  check(`${base}: hashes present`, /^[0-9a-f]{32}$/.test(p.hashes.md5) && /^[0-9a-f]{64}$/.test(p.hashes.sha256), '');
  check(`${base}: imphash present`, /^[0-9a-f]{32}$/.test(String(p.imphash)), p.imphash);

  if (base === 'lua53-64.dll') {
    check('lua53: exports named lua*', p.exports && p.exports.entries.some((e) => /^lua/i.test(e.name)), p.exports && p.exports.entries.length);
    check('lua53: exports count > 50', p.exports && p.exports.numberOfNames > 50, p.exports && p.exports.numberOfNames);
    check('lua53: export name lua53-64.dll', p.exports && /lua53/i.test(p.exports.name), p.exports && p.exports.name);
    check('lua53: DYNAMIC_BASE set', (oh.dllCharacteristicsNames || []).includes('DYNAMIC_BASE'), (oh.dllCharacteristicsNames || []).join(','));
    check('lua53: NX_COMPAT set', (oh.dllCharacteristicsNames || []).includes('NX_COMPAT'), (oh.dllCharacteristicsNames || []).join(','));
    check('lua53: HIGH_ENTROPY_VA set', (oh.dllCharacteristicsNames || []).includes('HIGH_ENTROPY_VA'), (oh.dllCharacteristicsNames || []).join(','));
    check('lua53: FORCE_INTEGRITY not set', !(oh.dllCharacteristicsNames || []).includes('FORCE_INTEGRITY'), (oh.dllCharacteristicsNames || []).join(','));
    check('lua53: no no-ASLR anomaly', !p.anomalies.some((a) => /ASLR/.test(a)), p.anomalies.join('|'));
    check('lua53: relocations present', p.relocations.present && p.relocations.blocks > 10, `${p.relocations.blocks} blocks`);
    check('lua53: rich header found', !!p.richHeader, p.richHeader && p.richHeader.toolCount);
  }
  if (base === 'unins000.exe') {
    check('unins000: signed', p.security && p.security.signed === true, '');
    check('unins000: cert names found', p.security && (p.security.names || []).length > 0, (p.security.names || []).join(';'));
    check('unins000: overlay present', p.overlay.present && p.overlay.size > 0, p.overlay.size);
    check('unins000: version info present', !!p.versionInfo, '');
    check('unins000: version keys non-empty', p.versionInfo && Object.keys(p.versionInfo.keys).length >= 3, p.versionInfo && Object.keys(p.versionInfo.keys).join(','));
    check('unins000: FileDescription', p.versionInfo && p.versionInfo.keys.FileDescription === 'Setup/Uninstall', p.versionInfo && p.versionInfo.keys.FileDescription);
    check('unins000: Translation var', p.versionInfo && !!p.versionInfo.vars.Translation, p.versionInfo && JSON.stringify(p.versionInfo.vars));
    check('unins000: TERMINAL_SERVER_AWARE set', (oh.dllCharacteristicsNames || []).includes('TERMINAL_SERVER_AWARE'), (oh.dllCharacteristicsNames || []).join(','));
    check('unins000: DYNAMIC_BASE + NX_COMPAT set', ['DYNAMIC_BASE', 'NX_COMPAT'].every((n) => (oh.dllCharacteristicsNames || []).includes(n)), (oh.dllCharacteristicsNames || []).join(','));
    check('unins000: resources have ICON', p.resources && Object.keys(p.resources.byType).some((k) => /ICON/.test(k)), Object.keys(p.resources.byType || {}).join(','));
  }
  if (base === 'Tutorial-x86_64.exe') {
    check('tutorial: no version resource', p.versionInfo === null, JSON.stringify(p.versionInfo && p.versionInfo.keys));
    check('tutorial: debug dir empty (FPC external DWARF)', (p.debug || []).length === 0, (p.debug || []).length);
    check('tutorial: .gnu_debuglink section', p.sections.some((s) => s.name === '.gnu_debuglink'), p.sections.map((s) => s.name).join(','));
    check('tutorial: overlay present', p.overlay.size > 0, p.overlay.size);
    check('tutorial: no rich header (FPC linker)', p.richHeader === null, '');
    check('tutorial: detected FPC/Lazarus', (p.detected || []).includes('FreePascal/Lazarus'), (p.detected || []).join(','));
    check('tutorial: resources MANIFEST', p.resources && /MANIFEST/.test(Object.keys(p.resources.byType).join(',')), Object.keys(p.resources.byType || {}).join(','));
    check('tutorial: no ASLR/DEP flagged', p.anomalies.some((a) => /ASLR/.test(a)), (p.anomalies || []).slice(0, 3).join('|'));
  }
  if (base === 'cheatengine-x86_64.exe') {
    check('ce64: version info present', !!p.versionInfo, '');
    check('ce64: version source', p.versionInfo && p.versionInfo.source === 'resource', p.versionInfo && p.versionInfo.source);
    check('ce64: FileDescription', p.versionInfo && /cheat engine/i.test(String(p.versionInfo.keys.FileDescription || '')), p.versionInfo && p.versionInfo.keys.FileDescription);
    check('ce64: ProductName genuinely empty (matches shell)', p.versionInfo && p.versionInfo.keys.ProductName === '', JSON.stringify(p.versionInfo && p.versionInfo.keys.ProductName));
    check('ce64: fixedFileInfo parsed', p.versionInfo && p.versionInfo.fixedFileInfo && p.versionInfo.fixedFileInfo.signature === '0xfeef04bd', p.versionInfo && p.versionInfo.fixedFileInfo && p.versionInfo.fixedFileInfo.fileVersion);
    check('ce64: version keys >= 5', p.versionInfo && Object.keys(p.versionInfo.keys).length >= 5, p.versionInfo && Object.keys(p.versionInfo.keys).length);
    check('ce64: detected FPC/Lazarus', (p.detected || []).includes('FreePascal/Lazarus'), (p.detected || []).join(','));
    check('ce64: strings hint CE', findStrings(buf, { min: 10, limit: 300000, filter: 'Cheat Engine' }).length > 0, '');
  }
  if (base === 'cheatengine-i386.exe') {
    check('ce32: signed', p.security && p.security.signed === true, '');
    check('ce32: signer name found', p.security && (p.security.names || []).length > 0, (p.security.names || []).join(';'));
    check('ce32: version info present', !!p.versionInfo, '');
    check('ce32: ProductName empty but FileDescription set', p.versionInfo && p.versionInfo.keys.ProductName === '' && p.versionInfo.keys.FileDescription === 'Cheat Engine', JSON.stringify(p.versionInfo && p.versionInfo.keys));
    check('ce32: CompanyName', p.versionInfo && p.versionInfo.keys.CompanyName === 'Cheat Engine', p.versionInfo && p.versionInfo.keys.CompanyName);
    check('ce32: fileVersion 7.x', p.versionInfo && /^7\./.test(p.versionInfo.fixedFileInfo.fileVersion), p.versionInfo && p.versionInfo.fixedFileInfo.fileVersion);
    check('ce32: strings hint CE', findStrings(buf, { min: 10, limit: 200000, filter: 'Cheat Engine' }).length > 0, '');
  }
}

// ---- helper layer -------------------------------------------------------
console.log('\n=== helpers');
const tut = path.join(CE_DIR, 'Tutorial-x86_64.exe');
if (fs.existsSync(tut)) {
  const buf = fs.readFileSync(tut);
  const p = parsePE(buf, { path: tut });

  const ascii = findStrings(buf, { min: 8, limit: 100000 });
  check('findStrings ascii', ascii.length > 1000, ascii.length);
  check('findStrings offset in range', ascii.every((s) => s.offset >= 0 && s.offset < buf.length), '');
  const u16 = findStrings(buf, { min: 8, limit: 100000, encoding: 'utf16' });
  check('findStrings utf16', u16.length > 100, u16.length);
  const filtered = findStrings(buf, { min: 6, limit: 500, filter: 'version' });
  check('findStrings filter', filtered.length > 0 && filtered.every((s) => /version/i.test(s.text)), filtered.length);
  const inText = findStrings(buf, { min: 6, limit: 50, sections: p.sections, sectionName: '.text' });
  check('findStrings section scope', inText.every((s) => {
    const t = p.sections.find((x) => x.name === '.text');
    return s.offset >= t.pointerToRawData && s.offset < t.pointerToRawData + t.sizeOfRawData;
  }), inText.length);

  const pat = parsePattern('48 89 5C 24 ?? 57 48 83 EC ?? 8B D9');
  check('parsePattern length', pat.bytes.length === 12 && pat.mask.filter(Boolean).length === 10, JSON.stringify(pat.mask));
  const hits = searchPattern(buf, pat, { sections: p.sections, imageBase: ohImage(p), max: 20 });
  console.log(`  prologue hits: ${hits.length}` + (hits[0] ? ` first=${JSON.stringify(hits[0])}` : ''));
  check('searchPattern returns array', Array.isArray(hits), hits.length);
  if (hits[0]) {
    check('searchPattern maps to rva', typeof hits[0].rva === 'number' && hits[0].rva > 0x1000, hits[0].rvaHex);
    check('searchPattern address rebased', /^0x1/.test(String(hits[0].address)), hits[0].address);
  }
  const wild = searchPattern(buf, '?? ?? ?? ?? ?? ?? ?? ?? E8', { max: 5 });
  check('searchPattern wildcard anchor', wild.length === 5, wild.length);
  let threw = false;
  try { parsePattern('?? ??'); } catch { threw = true; }
  check('parsePattern rejects all-wildcard', threw, '');
  threw = false;
  try { parsePattern('zz'); } catch { threw = true; }
  check('parsePattern rejects garbage', threw, '');

  const ent = entropyScan(buf, { window: 0x1000, step: 0x1000, threshold: 7.0 });
  console.log(`  entropy windows=${ent.windows} avg=${ent.average} overall=${ent.overall} hot=${ent.blockCount}`);
  check('entropyScan shape', ent.windows > 0 && typeof ent.average === 'number' && Array.isArray(ent.blocks), `${ent.windows}/${ent.blockCount}`);
  check('entropyScan overall matches hash path', Math.abs(ent.overall - pe.entropyOf(buf, 0, buf.length)) < 1e-9, ent.overall);

  const dump = hexdump(buf, 0, 48);
  check('hexdump lines', dump.split('\n').length === 3 && /^00000000  4d 5a/.test(dump), JSON.stringify(dump.split('\n')[0]));
  check('hexdump ascii col', dump.includes('|MZ'), '');
  check('readCString latin1', pe.readCString(buf, 0, 'latin1') === 'MZ\u0090', JSON.stringify(pe.readCString(buf, 0, 'latin1')));
  check('rvaToOffset miss', rvaToOffset(p.sections, 0) === null || rvaToOffset(p.sections, 0) === 0 || rvaToOffset(p.sections, 0x7ffffff0) === null, String(rvaToOffset(p.sections, 0x7ffffff0)));
  check('scanPackMarkers clean', Array.isArray(p.packMarkers), p.packMarkers.join(','));
  console.log('\n' + dump);
} else {
  console.log('  SKIP (tutorial missing)');
}

function ohImage(p) {
  return p.optionalHeader.imageBase;
}

console.log('\n' + lines.join('\n'));
console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S) out of ' + lines.length}`);
process.exit(failures === 0 ? 0 : 1);
