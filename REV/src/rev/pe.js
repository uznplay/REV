'use strict';
/**
 * Pure-Node PE / binary analysis primitives.  No native deps and no external
 * tools, so it survives the esbuild one-file bundle and runs anywhere node runs.
 *
 * Consumed by src/rev/static-tools.js.  Never talks to Cheat Engine.
 */
const fs = require('fs');
const crypto = require('crypto');

const MACHINE_TYPES = {
  0x014c: 'I386',
  0x8664: 'AMD64',
  0x01c0: 'ARM',
  0x01c4: 'ARMNT',
  0xaa64: 'ARM64',
  0x0bc2: 'ARM64EC',
  0x051c: 'IA64',
  0x0ebc: 'RISC-V64',
  0x0ce4: 'RISC-V32',
};

const FILE_CHARACTERISTICS = [
  [0x0001, 'RELOCS_STRIPPED'],
  [0x0002, 'EXECUTABLE_IMAGE'],
  [0x0004, 'LINE_NUMS_STRIPPED'],
  [0x0008, 'LOCAL_SYMS_STRIPPED'],
  [0x0020, 'BIG_ENDIAN'],
  [0x0080, '32BIT_MACHINE'],
  [0x0100, 'DEBUG_STRIPPED'],
  [0x0200, 'REMOVABLE_RUN_FROM_SWAP'],
  [0x0400, 'NET_RUN_FROM_SWAP'],
  [0x0800, 'SYSTEM'],
  [0x1000, 'UP_SYSTEM_ONLY'],
  [0x2000, 'DLL'],
];

const SECTION_CHARACTERISTICS = [
  [0x00000020, 'CNT_CODE'],
  [0x00000040, 'CNT_INITIALIZED_DATA'],
  [0x00000080, 'CNT_UNINITIALIZED_DATA'],
  [0x01000000, 'MEM_DISCARDABLE'],
  [0x02000000, 'MEM_NOT_CACHED'],
  [0x04000000, 'MEM_NOT_PAGED'],
  [0x08000000, 'MEM_SHARED'],
  [0x10000000, 'MEM_EXECUTE'],
  [0x20000000, 'MEM_READ'],
  [0x40000000, 'MEM_WRITE'],
];

// Exact IMAGE_DLLCHARACTERISTICS_* values from winnt.h. Getting these right matters:
// ASLR/DEP/CFG reporting is the first thing an analyst reads out of a PE.
const DLL_CHARACTERISTICS = [
  [0x0020, 'HIGH_ENTROPY_VA'],
  [0x0040, 'DYNAMIC_BASE'],
  [0x0080, 'FORCE_INTEGRITY'],
  [0x0100, 'NX_COMPAT'],
  [0x0200, 'NO_ISOLATION'],
  [0x0400, 'NO_SEH'],
  [0x0800, 'NO_BIND'],
  [0x1000, 'APPCONTAINER'],
  [0x2000, 'WDM_DRIVER'],
  [0x4000, 'GUARD_CF'],
  [0x8000, 'TERMINAL_SERVER_AWARE'],
];

const SUBSYSTEMS = {
  0: 'UNKNOWN', 1: 'NATIVE', 2: 'WINDOWS_GUI', 3: 'WINDOWS_CUI', 5: 'OS2_CUI',
  7: 'POSIX_CUI', 8: 'NATIVE_WINDOWS', 9: 'WINDOWS_GUI_CUI', 11: 'XBOX',
  14: 'BOOT_APPLICATION', 16: 'ROM_IMAGE',
};

const DATA_DIRECTORY_NAMES = [
  'EXPORT', 'IMPORT', 'RESOURCE', 'EXCEPTION', 'CERTIFICATE', 'BASE_RELOCATION',
  'DEBUG', 'ARCHITECTURE', 'GLOBAL_PTR', 'TLS_TABLE', 'LOAD_CONFIG_TABLE',
  'BOUND_IMPORT', 'IAT', 'DELAY_IMPORT', 'CLR_RUNTIME_HEADER', 'RESERVED',
];

const DEBUG_TYPES = {
  0: 'UNKNOWN', 1: 'COFF', 2: 'CODEVIEW', 3: 'FPO', 4: 'MISC', 5: 'EXCEPTION',
  6: 'FIXINFO', 7: 'OMAP_TO_SRC', 8: 'OMAP_FROM_SRC', 9: 'BORLAND', 10: 'RESERVED10',
  11: 'CLSID', 12: 'VC_FEATURE', 13: 'COFF_INCLUDES', 14: 'PGO', 15: 'ETW',
  16: 'GO', 17: 'LDG_DUMP',
};

const RT_NAME = {
  1: 'CURSOR', 2: 'BITMAP', 3: 'ICON', 4: 'MENU', 5: 'DIALOG', 6: 'STRING',
  7: 'FONTDIR', 8: 'FONT', 9: 'ACCELERATOR', 10: 'RCDATA', 11: 'MESSAGETABLE',
  12: 'GROUP_CURSOR', 13: 'LEGACY_VERSION', 14: 'GROUP_ICON', 16: 'VERSION',
  17: 'DLGINCLUDE', 19: 'PLUGPLAY', 20: 'VXD', 21: 'ANICURSOR', 22: 'ANIICON',
  23: 'HTML', 24: 'MANIFEST',
};

// Historical alias kept so callers can use either name.
const RESOURCE_TYPES = RT_NAME;

// ---------------------------------------------------------------- utilities

function entropyOf(buf, start = 0, end = buf.length) {
  if (end <= start) return 0;
  const counts = new Array(256).fill(0);
  for (let i = start; i < end; i++) counts[buf[i]]++;
  const total = end - start;
  let e = 0;
  for (let i = 0; i < 256; i++) {
    if (!counts[i]) continue;
    const p = counts[i] / total;
    e -= p * Math.log2(p);
  }
  return Math.round(e * 10000) / 10000;
}

function hexBytes(buf, limit = buf.length) {
  const out = [];
  for (let i = 0; i < Math.min(buf.length, limit); i++) out.push(buf[i].toString(16).padStart(2, '0'));
  return out.join(' ');
}

function flagNames(value, table) {
  const out = [];
  for (const [bit, name] of table) if (value & bit) out.push(name);
  return out;
}

function rvaToOffset(sections, rva) {
  for (const s of sections) {
    const span = Math.max(s.virtualSize, s.sizeOfRawData) || 1;
    if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
      const off = s.pointerToRawData + (rva - s.virtualAddress);
      if (off >= 0) return off;
    }
  }
  return null;
}

function readCString(buf, offset, encoding = 'latin1') {
  if (offset === null || offset === undefined || offset < 0 || offset >= buf.length) return '';
  if (encoding === 'utf16le') {
    let end = offset;
    while (end + 1 < buf.length && !(buf[end] === 0 && buf[end + 1] === 0)) end += 2;
    return buf.subarray(offset, end).toString('utf16le');
  }
  let end = offset;
  while (end < buf.length && buf[end] !== 0) end++;
  return buf.subarray(offset, end).toString(encoding);
}

// ---------------------------------------------------------------- PE header

/** Parses a PE image from a Buffer.  Tolerant: bad fields degrade to null/[]. */
function parsePE(buf, opts = {}) {
  const out = {
    path: opts.path || null,
    size: buf.length,
    valid: false,
    errors: [],
  };

  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    out.errors.push('Missing MZ signature: not a PE/COFF image');
    return out;
  }

  const nt = buf.readUInt32LE(0x3c);
  out.dosHeader = {
    e_lfanew: nt,
    imagesize: buf.readUInt16LE(0x0a),
    oemId: buf.readUInt16LE(0x3e),
    stub: buf.subarray(0x40, Math.min(nt, 0x80)).toString('latin1').replace(/[^\x20-\x7e]/g, '').slice(0, 32),
  };
  if (nt <= 0 || nt + 248 > buf.length || buf.readUInt32LE(nt) !== 0x00004550) {
    out.errors.push(`Invalid PE signature at offset 0x${nt.toString(16)}`);
    return out;
  }
  out.valid = true;
  out.peOffset = nt;

  const machine = buf.readUInt16LE(nt + 4);
  const numberOfSections = buf.readUInt16LE(nt + 6);
  const timeDateStamp = buf.readUInt32LE(nt + 8);
  const numberOfSymbols = buf.readUInt32LE(nt + 16);
  const sizeOfOptionalHeader = buf.readUInt16LE(nt + 20);
  const fileCharacteristics = buf.readUInt16LE(nt + 22);

  out.fileHeader = {
    machine,
    machineName: MACHINE_TYPES[machine] || `0x${machine.toString(16)}`,
    numberOfSections,
    timeDateStamp,
    timestamp: timeDateStamp ? new Date(timeDateStamp * 1000).toISOString().replace('.000Z', 'Z') : null,
    pointerToSymbolTable: buf.readUInt32LE(nt + 12),
    numberOfSymbols,
    sizeOfOptionalHeader,
    characteristics: fileCharacteristics,
    characteristicsNames: flagNames(fileCharacteristics, FILE_CHARACTERISTICS),
    isDLL: !!(fileCharacteristics & 0x2000),
    isDriver: !!(fileCharacteristics & 0x2000) === false && buf.readUInt16LE(nt + 24 + 68) === 1,
  };

  const ohOff = nt + 24;
  const magic = buf.readUInt16LE(ohOff);
  if (magic !== 0x10b && magic !== 0x20b) {
    out.errors.push(`Unknown optional header magic 0x${magic.toString(16)}`);
    return out;
  }
  const pe32p = magic === 0x20b;
  const ptr = pe32p ? 8 : 4;
  const readPtr = (o) => (pe32p ? Number(buf.readBigUInt64LE(o)) : buf.readUInt32LE(o));

  const baseOfDataOff = pe32p ? null : ohOff + 24;
  const imageBase = readPtr(pe32p ? ohOff + 24 : ohOff + 28);
  // SectionAlignment is at ohOff+32 for BOTH PE32 and PE32+; only the fields
  // from ImageBase onward differ in size, which is why ptr is used below.
  const afterBase = ohOff + 32;
  const sizeOfImage = buf.readUInt32LE(afterBase + 24);
  const sizeOfHeaders = buf.readUInt32LE(afterBase + 28);
  const checkSum = buf.readUInt32LE(afterBase + 32);
  const subsystem = buf.readUInt16LE(afterBase + 36);
  const dllCharacteristics = buf.readUInt16LE(afterBase + 38);
  const sizeTableOff = afterBase + 40;
  const numberOfRvaAndSizes = buf.readUInt32LE(sizeTableOff + ptr * 4 + 4);
  const ddOff = sizeTableOff + ptr * 4 + 8;

  const dataDirectories = [];
  for (let i = 0; i < Math.min(numberOfRvaAndSizes || 16, 16); i++) {
    if (ddOff + i * 8 + 8 > buf.length) break;
    const rva = buf.readUInt32LE(ddOff + i * 8);
    const size = buf.readUInt32LE(ddOff + i * 8 + 4);
    dataDirectories.push({
      index: i,
      name: DATA_DIRECTORY_NAMES[i],
      rva,
      rvaHex: `0x${rva.toString(16)}`,
      size,
      present: rva !== 0 && size !== 0,
    });
  }

  out.is64 = pe32p;
  out.optionalHeader = {
    magic,
    pe32p,
    linkerVersion: `${buf.readUInt8(ohOff + 2)}.${buf.readUInt8(ohOff + 3)}`,
    sizeOfCode: buf.readUInt32LE(ohOff + 4),
    sizeOfInitializedData: buf.readUInt32LE(ohOff + 8),
    sizeOfUninitializedData: buf.readUInt32LE(ohOff + 12),
    addressOfEntryPoint: buf.readUInt32LE(ohOff + 16),
    entryPointHex: `0x${buf.readUInt32LE(ohOff + 16).toString(16)}`,
    entryPointVa: `0x${(imageBase + buf.readUInt32LE(ohOff + 16)).toString(16)}`,
    baseOfCode: buf.readUInt32LE(ohOff + 20),
    baseOfData: baseOfDataOff ? buf.readUInt32LE(baseOfDataOff) : null,
    imageBase,
    imageBaseHex: `0x${imageBase.toString(16)}`,
    sectionAlignment: buf.readUInt32LE(afterBase),
    fileAlignment: buf.readUInt32LE(afterBase + 4),
    osVersion: `${buf.readUInt16LE(afterBase + 8)}.${buf.readUInt16LE(afterBase + 10)}`,
    imageVersion: `${buf.readUInt16LE(afterBase + 12)}.${buf.readUInt16LE(afterBase + 14)}`,
    subsystemVersion: `${buf.readUInt16LE(afterBase + 16)}.${buf.readUInt16LE(afterBase + 18)}`,
    sizeOfImage,
    sizeOfHeaders,
    checkSum,
    checkSumHex: `0x${checkSum.toString(16)}`,
    subsystem,
    subsystemName: SUBSYSTEMS[subsystem] || String(subsystem),
    dllCharacteristics,
    dllCharacteristicsNames: flagNames(dllCharacteristics, DLL_CHARACTERISTICS),
    sizeOfStackReserve: readPtr(sizeTableOff),
    sizeOfStackCommit: readPtr(sizeTableOff + ptr),
    sizeOfHeapReserve: readPtr(sizeTableOff + ptr * 2),
    sizeOfHeapCommit: readPtr(sizeTableOff + ptr * 3),
    loaderFlags: buf.readUInt32LE(sizeTableOff + ptr * 4),
    numberOfRvaAndSizes,
    dataDirectories,
  };
  out.dataDirectories = dataDirectories;
  const dir = (name) => dataDirectories.find((d) => d.name === name) || { rva: 0, size: 0, present: false };

  // --- sections ---
  const secOff = ddOff + dataDirectories.length * 8;
  const sections = [];
  for (let i = 0; i < numberOfSections; i++) {
    const o = secOff + i * 40;
    if (o + 40 > buf.length) break;
    let name = buf.subarray(o, o + 8).toString('latin1').replace(/\0.*$/, '');
    const longName = /^\/(\d+)$/.exec(name);
    if (longName) {
      // PE with long section names: PointerToSymbolTable points at the COFF
      // string table that follows the section array.
      const strBase = out.fileHeader.pointerToSymbolTable || secOff + numberOfSections * 40;
      const strOff = strBase + parseInt(longName[1], 10);
      name = readCString(buf, strOff) || name;
    }
    const virtualSize = buf.readUInt32LE(o + 8);
    const virtualAddress = buf.readUInt32LE(o + 12);
    const sizeOfRawData = buf.readUInt32LE(o + 16);
    const pointerToRawData = buf.readUInt32LE(o + 20);
    const characteristics = buf.readUInt32LE(o + 36);
    const start = Math.max(0, Math.min(pointerToRawData, buf.length));
    const end = Math.max(start, Math.min(pointerToRawData + sizeOfRawData, buf.length));
    sections.push({
      index: i,
      name,
      nameHex: hexBytes(buf.subarray(o, o + 8)),
      virtualSize,
      virtualAddress,
      virtualAddressHex: `0x${virtualAddress.toString(16)}`,
      sizeOfRawData,
      pointerToRawData,
      pointerToRelocations: buf.readUInt32LE(o + 24),
      numberOfRelocations: buf.readUInt32LE(o + 28),
      numberOfLinenumbers: buf.readUInt32LE(o + 30),
      characteristics,
      characteristicsNames: flagNames(characteristics, SECTION_CHARACTERISTICS),
      entropy: sizeOfRawData ? entropyOf(buf, start, end) : 0,
      looksPacked: sizeOfRawData > 0x1000 && entropyOf(buf, start, end) > 7.0,
      executable: !!(characteristics & 0x10000000),
      writable: !!(characteristics & 0x40000000),
      readable: !!(characteristics & 0x20000000) || !!(characteristics & 0x40000000),
    });
  }
  out.sections = sections;
  out.sectionTableOffset = secOff;

  const offOf = (rva) => rvaToOffset(sections, rva);

  // --- directory payloads ---
  out.imports = parseImports(buf, offOf, ptr, dir('IMPORT'), dir('DELAY_IMPORT'));
  out.exports = parseExports(buf, offOf, dir('EXPORT'));
  out.debug = parseDebugDirectory(buf, offOf, dir('DEBUG'));
  out.resources = parseResources(buf, offOf, dir('RESOURCE'));
  out.tls = parseTls(buf, offOf, dir('TLS_TABLE'), ptr);
  out.loadConfig = parseLoadConfig(buf, offOf, dir('LOAD_CONFIG_TABLE'));
  out.clr = parseClrHeader(buf, offOf, dir('CLR_RUNTIME_HEADER'));
  out.relocations = parseBasereloc(buf, offOf, dir('BASE_RELOCATION'));
  out.security = parseSecurityDirectory(buf, dir('CERTIFICATE'));
  out.richHeader = parseRichHeader(buf);
  out.overlay = computeOverlay(buf, sections, out.optionalHeader);
  out.versionInfo = readVersionInfo(buf, offOf, out.resources);
  out.packMarkers = scanPackMarkers(buf);
  out.anomalies = detectAnomalies(out);
  out.detected = detectFlavors(out, buf);
  out.hashes = hashBytes(buf);
  out.imphash = computeImphash(out.imports);
  return out;
}

function parseImports(buf, offOf, ptrSize, importDir, delayDir) {
  const result = { dllCount: 0, functionCount: 0, modules: [], functions: [], delay: [] };
  const off = importDir.present ? offOf(importDir.rva) : null;
  if (off !== null && off !== undefined && off + 20 <= buf.length) {
    for (let i = 0; i < 1024; i++) {
      const e = off + i * 20;
      if (e + 20 > buf.length) break;
      const originalFirstThunk = buf.readUInt32LE(e);
      const forwarderChain = buf.readUInt32LE(e + 4);
      const timeDateStamp = buf.readUInt32LE(e + 8);
      const nameRva = buf.readUInt32LE(e + 12);
      const firstThunk = buf.readUInt32LE(e + 16);
      if (!originalFirstThunk && !nameRva && !firstThunk) break;
      const nameOff = offOf(nameRva);
      const dll = nameOff !== null ? readCString(buf, nameOff) : '';
      if (!dll) continue;
      const thunkRva = originalFirstThunk || firstThunk;
      const thunkOff = offOf(thunkRva);
      const module = {
        dll,
        forwarded: !!forwarderChain,
        bound: !!(firstThunk && firstThunk !== originalFirstThunk),
        timeDateStamp: timeDateStamp ? new Date(timeDateStamp * 1000).toISOString().replace('.000Z', 'Z') : null,
        functions: [],
      };
      if (thunkOff !== null) {
        for (let j = 0; j < 4096; j++) {
          const te = thunkOff + j * ptrSize;
          if (te + ptrSize > buf.length) break;
          const value = ptrSize === 8 ? Number(buf.readBigUInt64LE(te)) : buf.readUInt32LE(te);
          if (value === 0) break;
          const ordinalBit = ptrSize === 8 ? 0x8000000000000000 : 0x80000000;
          if (value >= ordinalBit || (value & ordinalBit) === ordinalBit) {
            const ord = value & 0xffff;
            module.functions.push({ name: `ordinal#${ord}`, ordinal: ord, hint: null });
          } else {
            const fnOff = offOf(value & 0x7fffffff);
            if (fnOff === null || fnOff + 4 > buf.length) continue;
            const hint = buf.readUInt16LE(fnOff);
            const fn = readCString(buf, fnOff + 2);
            if (fn) module.functions.push({ name: fn, hint, ordinal: null });
          }
        }
      }
      result.modules.push(module);
      for (const f of module.functions) result.functions.push({ dll, ...f });
      result.dllCount++;
    }
  }
  result.functionCount = result.functions.length;

  const doff = delayDir && delayDir.present ? offOf(delayDir.rva) : null;
  if (doff !== null && doff !== undefined && doff + 32 <= buf.length) {
    for (let i = 0; i < 256; i++) {
      const e = doff + i * 32;
      if (e + 32 > buf.length) break;
      const attrs = buf.readUInt32LE(e);
      const nameRva = buf.readUInt32LE(e + 4);
      if (!nameRva) break;
      const nameOff = offOf(nameRva);
      result.delay.push({
        dll: nameOff !== null ? readCString(buf, nameOff) : '',
        attrs,
        moduleTableRva: `0x${buf.readUInt32LE(e + 8).toString(16)}`,
        importAddressRva: `0x${buf.readUInt32LE(e + 12).toString(16)}`,
      });
    }
  }
  return result;
}

function parseExports(buf, offOf, exportDir) {
  if (!exportDir.present) return null;
  const off = offOf(exportDir.rva);
  if (off === null || off === undefined || off + 40 > buf.length) return null;
  // IMAGE_EXPORT_DIRECTORY layout (all RVAs).
  const numberOfFunctions = buf.readUInt32LE(off + 20);
  const numberOfNames = buf.readUInt32LE(off + 24);
  const nameRva = buf.readUInt32LE(off + 12);
  const ordinalBase = buf.readUInt32LE(off + 16);
  const addrTableOff = offOf(buf.readUInt32LE(off + 28));
  const namePtrOff = offOf(buf.readUInt32LE(off + 32));
  const ordinalTableOff = offOf(buf.readUInt32LE(off + 36));
  const entries = [];
  if (addrTableOff !== null && namePtrOff !== null && ordinalTableOff !== null) {
    for (let i = 0; i < Math.min(numberOfNames, 100000); i++) {
      const np = namePtrOff + i * 4;
      const op = ordinalTableOff + i * 2;
      if (np + 4 > buf.length || op + 2 > buf.length) break;
      const index = buf.readUInt16LE(op);
      const fp = addrTableOff + index * 4;
      if (fp + 4 > buf.length) break;
      const funcRva = buf.readUInt32LE(fp);
      const nOff = offOf(buf.readUInt32LE(np));
      const name = nOff === null ? '' : readCString(buf, nOff);
      const insideExportBlock = funcRva >= exportDir.rva && funcRva < exportDir.rva + exportDir.size;
      entries.push({
        name,
        ordinal: index + ordinalBase,
        rva: `0x${funcRva.toString(16)}`,
        forwardedTo: insideExportBlock && funcRva ? readCString(buf, offOf(funcRva) ?? -1) : null,
      });
    }
  }
  return {
    name: readCString(buf, offOf(nameRva) ?? -1),
    characteristics: buf.readUInt32LE(off),
    timeDateStamp: buf.readUInt32LE(off + 4),
    version: `${buf.readUInt16LE(off + 8)}.${buf.readUInt16LE(off + 10)}`,
    numberOfFunctions,
    numberOfNames,
    base: ordinalBase,
    entries,
  };
}

function parseDebugDirectory(buf, offOf, debugDir) {
  const off = debugDir.present ? offOf(debugDir.rva) : null;
  if (off === null || off === undefined) return [];
  const list = [];
  for (let i = 0; i < 128; i++) {
    const e = off + i * 28;
    if (e + 28 > buf.length) break;
    const characteristics = buf.readUInt32LE(e);
    const timeDateStamp = buf.readUInt32LE(e + 4);
    const type = buf.readUInt32LE(e + 12);
    const sizeOfData = buf.readUInt32LE(e + 16);
    const addressOfRawData = buf.readUInt32LE(e + 20);
    const pointerToRawData = buf.readUInt32LE(e + 24);
    if (!characteristics && !timeDateStamp && !type && !sizeOfData && !addressOfRawData && !pointerToRawData) break;
    const entry = {
      type,
      typeName: DEBUG_TYPES[type] || `0x${type.toString(16)}`,
      timeDateStamp,
      sizeOfData,
      rawOffset: pointerToRawData,
    };
    if (pointerToRawData && pointerToRawData + 24 <= buf.length && (type === 2 || type === 1 || type === 13)) {
      const sig = buf.subarray(pointerToRawData, pointerToRawData + 4).toString('latin1');
      if (sig === 'RSDS') {
        const g = buf.subarray(pointerToRawData + 4, pointerToRawData + 20);
        entry.codeView = {
          signature: 'RSDS',
          guid: [
            g.readUInt32LE(0).toString(16).padStart(8, '0'),
            g.readUInt16LE(4).toString(16).padStart(4, '0'),
            g.readUInt16LE(6).toString(16).padStart(4, '0'),
            g.subarray(8, 16).toString('hex').toUpperCase(),
          ].join('-').toUpperCase(),
          age: buf.readUInt32LE(pointerToRawData + 20),
          pdbPath: readCString(buf, pointerToRawData + 24),
        };
      } else if (sig === 'NB10' || sig === 'NFTE' || sig === 'ELF') {
        entry.codeView = { signature: sig.trim(), pdbPath: readCString(buf, pointerToRawData + (sig === 'ELF' ? 4 : 16)) };
      }
    }
    list.push(entry);
  }
  return list;
}

function parseResources(buf, offOf, resourceDir) {
  if (!resourceDir.present) return null;
  const baseRva = resourceDir.rva;
  const baseOff = offOf(baseRva);
  if (baseOff === null || baseOff === undefined) return null;

  const types = [];
  const entries = [];
  const byType = {};

  const readLabel = (raw, level) => {
    // Bit 31 of the Name field selects an inline Unicode name instead of an id.
    if (raw & 0x80000000) {
      const o = offOf(baseRva + (raw & 0x7fffffff));
      if (o === null || o === undefined || o + 2 > buf.length) return { id: null, name: 'unnamed', custom: true };
      const chars = buf.readUInt16LE(o);
      const name = buf.toString('utf16le', o + 2, Math.min(buf.length, o + 2 + chars * 2)) || 'unnamed';
      return { id: null, name, custom: true };
    }
    if (level === 0) return { id: raw, name: RT_NAME[raw] || `TYPE_${raw}`, custom: false };
    return { id: raw, name: String(raw), custom: false };
  };

  // IMAGE_RESOURCE_DIRECTORY_ENTRY.OffsetToData: bit31 SET = offset of another
  // directory, bit31 CLEAR = offset of an IMAGE_RESOURCE_DATA_ENTRY. Offsets are
  // always relative to the start of the resource directory (the root).
  const walk = (rva, level, trail, typeId) => {
    if (level > 3) return;
    const off = offOf(rva);
    if (off === null || off === undefined || off + 16 > buf.length) return;
    const namedEntries = buf.readUInt16LE(off + 12);
    const idEntries = buf.readUInt16LE(off + 14);
    const total = Math.min(namedEntries + idEntries, 4096);
    for (let i = 0; i < total; i++) {
      const e = off + 16 + i * 8;
      if (e + 8 > buf.length) break;
      const rawName = buf.readUInt32LE(e);
      const rawNext = buf.readUInt32LE(e + 4);
      const label = readLabel(rawName, level);
      const nextTrail = trail.concat(label.name);
      const nextTypeId = level === 0 ? label.id : typeId;
      if (!(rawNext & 0x80000000)) {
        const deOff = offOf(baseRva + (rawNext & 0x7fffffff));
        if (deOff === null || deOff === undefined || deOff + 12 > buf.length) continue;
        const dataRva = buf.readUInt32LE(deOff);
        const size = buf.readUInt32LE(deOff + 4);
        const codepage = buf.readUInt32LE(deOff + 8);
        const dataOff = offOf(dataRva);
        if (entries.length < 5000) {
          entries.push({
            type: nextTrail[0] || label.name,
            typeId: nextTypeId,
            name: nextTrail[1] !== undefined ? nextTrail[1] : '',
            language: nextTrail[2] !== undefined ? nextTrail[2] : '',
            rva: dataRva,
            offset: dataOff,
            size,
            codepage,
          });
        }
      } else {
        if (level === 0) types.push({ id: label.id, name: label.name, custom: label.custom });
        walk(baseRva + (rawNext & 0x7fffffff), level + 1, nextTrail, nextTypeId);
      }
    }
  };
  walk(baseRva, 0, [], null);

  for (const e of entries) byType[e.type] = (byType[e.type] || 0) + 1;
  return {
    rva: baseRva,
    offset: baseOff,
    size: resourceDir.size,
    typeCount: types.length,
    entryCount: entries.length,
    types: types.map((t) => ({ ...t, count: byType[t.name] || 0 })),
    byType,
    entries,
  };
}

function parseTls(buf, offOf, tlsDir, ptr) {
  if (!tlsDir.present) return null;
  const off = offOf(tlsDir.rva);
  if (off === null || off === undefined || off + ptr * 4 + 4 > buf.length) return null;
  const readP = (o) => (ptr === 8 ? Number(buf.readBigUInt64LE(o)) : buf.readUInt32LE(o));
  const readD = (o) => (o >= 0 && o + 4 <= buf.length ? buf.readUInt32LE(o) : 0);
  const sizeOfCallBacks = readD(off + ptr * 4);
  return {
    startAddressOfRawData: `0x${readP(off).toString(16)}`,
    endAddressOfRawData: `0x${readP(off + ptr).toString(16)}`,
    addressOfIndex: `0x${readP(off + ptr * 2).toString(16)}`,
    addressOfCallBacks: `0x${readP(off + ptr * 3).toString(16)}`,
    sizeOfCallBacks,
    callbackCount: Math.min(Math.floor(sizeOfCallBacks / ptr), 64),
    fillValue: readD(off + ptr * 4 + 4),
    characteristics: readD(off + ptr * 4 + 8),
  };
}

function parseLoadConfig(buf, offOf, configDir) {
  if (!configDir.present) return null;
  const off = offOf(configDir.rva);
  if (off === null || off === undefined || off + 4 > buf.length) return null;
  const size = buf.readUInt32LE(off);
  const at = (o) => (off + o + 4 <= buf.length ? buf.readUInt32LE(off + o) : null);
  const out = { size };
  if (size >= 68) out.sehTableRva = `0x${(at(56) || 0).toString(16)}`;
  if (size >= 76) out.sehCount = at(68) !== null ? Math.floor((at(72) || 0) / 4) : null;
  if (size >= 92) out.guardFlags = at(88);
  if (size >= 76) out.guardCfCheckFunctionBitmap = `0x${(at(72) || 0).toString(16)}`;
  if (size >= 148) out.guardAddressOfTakeFunctionAddressTable = `0x${(at(140) || 0).toString(16)}`;
  if (size >= 40) out.chpeMetadataRva = `0x${(at(64) || 0).toString(16)}`;
  return out;
}

function parseClrHeader(buf, offOf, clrDir) {
  if (!clrDir.present) return null;
  const off = offOf(clrDir.rva);
  if (off === null || off === undefined || off + 8 > buf.length) return null;
  const cb = buf.readUInt32LE(off);
  const rva = buf.readUInt32LE(off + 4);
  const out = { cb, metadataRva: `0x${rva.toString(16)}`, isDotNet: false };
  const metaOff = offOf(rva);
  if (metaOff !== null && metaOff !== undefined && metaOff + 12 <= buf.length) {
    const sig = buf.readUInt32LE(metaOff);
    out.metadataSignature = sig === 0x424a5342 ? 'BSJB' : `0x${sig.toString(16)}`;
    out.isDotNet = sig === 0x424a5342;
    if (out.isDotNet) {
      out.minorVersion = buf.readUInt16LE(metaOff + 4);
      out.majorVersion = buf.readUInt16LE(metaOff + 6);
      out.runtimeVersion = readCString(buf, metaOff + 12);
    }
  }
  return out;
}

function parseBasereloc(buf, offOf, relocDir) {
  if (!relocDir.present) return { present: false, blocks: 0, entries: 0, byType: {} };
  const off = offOf(relocDir.rva);
  if (off === null || off === undefined) return { present: true, blocks: 0, entries: 0, byType: {} };
  const TYPES = { 0: 'ABSOLUTE', 3: 'HIGHLOW', 5: 'DIR64', 6: 'HIGHADR', 10: 'ARM_MOV32' };
  const byType = {};
  let blocks = 0;
  let entries = 0;
  let cursor = off;
  const end = Math.min(off + relocDir.size, buf.length);
  for (let i = 0; i < 65536 && cursor + 8 <= end; i++) {
    const pageRva = buf.readUInt32LE(cursor);
    const block = buf.readUInt32LE(cursor + 4);
    if (block < 8) break;
    blocks++;
    const count = Math.floor((block - 8) / 2);
    for (let j = 0; j < count && cursor + 8 + j * 2 + 2 <= buf.length; j++) {
      const v = buf.readUInt16LE(cursor + 8 + j * 2);
      const t = v >> 12;
      const label = TYPES[t] || `type${t}`;
      byType[label] = (byType[label] || 0) + 1;
      entries++;
    }
    cursor += block;
  }
  return { present: true, rva: relocDir.rva, blocks, entries, byType };
}

function parseSecurityDirectory(buf, certDir) {
  if (!certDir.present) return null;
  // The certificate directory stores a raw file offset, not an RVA.
  const off = certDir.rva;
  if (off + 8 > buf.length) return null;
  const length = buf.readUInt32LE(off);
  const revision = buf.readUInt16LE(off + 4);
  const certificateType = buf.readUInt16LE(off + 6);
  const derStart = off + 8;
  const derEnd = Math.min(buf.length, derStart + Math.max(0, length - 8));
  const out = {
    fileOffset: off,
    revision: `${revision >> 8}.${revision & 0xff}`,
    certificateType,
    certificateTypeName: { 0: 'NONE', 1: 'X509', 2: 'X509_LINK', 3: 'MINCORE_SIGNER', 4: 'RSA_SIGN', 5: 'PKCS1_SIGN' }[certificateType] || String(certificateType),
    declaredLength: length,
    actualLength: Math.max(0, derEnd - derStart),
    signed: certificateType !== 0 && derEnd > derStart,
  };
  if (out.signed) {
    out.thumbprintSha1 = crypto.createHash('sha1').update(buf.subarray(derStart, derEnd)).digest('hex');
    out.md5 = crypto.createHash('md5').update(buf.subarray(derStart, derEnd)).digest('hex');
    out.names = extractDerNames(buf, derStart, derEnd);
    out.times = extractDerTimes(buf, derStart, derEnd);
    // A declared length that does not reach EOF is the classic "signature blob
    // was truncated / appended garbage after it" case.
    out.coverageEnd = derEnd;
    out.trailingAfterCert = buf.length - derEnd;
  }
  return out;
}

// CN=... values inside the PKCS#7 blob: OID 2.5.4.3 (55 04 03) + a string tag.
function extractDerNames(buf, start, end) {
  const names = [];
  for (let i = start; i + 4 <= end && names.length < 32; i++) {
    if (buf[i] === 0x55 && buf[i + 1] === 0x04 && buf[i + 2] === 0x03) {
      const tag = buf[i + 3];
      if (tag !== 0x0c && tag !== 0x13 && tag !== 0x16) continue;
      const len = buf[i + 4];
      if (len === undefined || len > 0x80 || i + 5 + len > end) continue;
      const s = buf.subarray(i + 5, i + 5 + len).toString('utf8');
      if (s && !names.includes(s)) names.push(s);
      i += 4 + len;
    }
  }
  return names;
}

function extractDerTimes(buf, start, end) {
  const times = [];
  for (let i = start; i + 2 <= end && times.length < 8; i++) {
    if ((buf[i] === 0x17 || buf[i] === 0x18) && buf[i + 1] <= 0x20 && buf[i + 1] >= 11) {
      const s = buf.subarray(i + 2, i + 2 + buf[i + 1]).toString('ascii');
      if (/^\d{10,15}Z?$/.test(s)) {
        times.push(s);
        i += 1 + buf[i + 1];
        continue;
      }
    }
  }
  return times;
}

function parseRichHeader(buf) {
  const limit = Math.min(buf.length - 8, 0x2000);
  let idx = -1;
  for (let i = 0x40; i < limit; i++) {
    if (buf[i] === 0x52 && buf[i + 1] === 0x69 && buf[i + 2] === 0x63 && buf[i + 3] === 0x68) {
      idx = i;
      break;
    }
  }
  if (idx < 0 || idx + 8 > buf.length) return null;
  // "Rich" is always followed by the plain-text XOR key.
  const xorKey = buf.readUInt32LE(idx + 4);
  // The block starts at the "DanS" marker, followed by zero padding, then the
  // same key in plain text, then 8-byte XOR'd version records up to "Rich".
  let dansOff = -1;
  for (let i = 0x40; i + 4 <= idx; i++) {
    if (buf[i] === 0x44 && buf[i + 1] === 0x61 && buf[i + 2] === 0x6e && buf[i + 3] === 0x53) {
      dansOff = i;
      break;
    }
  }
  let start = idx - 8;
  if (dansOff >= 0) {
    let p = dansOff + 4;
    while (p + 8 <= idx && buf.readUInt32LE(p) === 0) p += 4;
    start = p + 4;
  }
  const compId = (id) => {
    const names = {
      1: 'Linker', 2: 'C', 3: 'C++', 5: 'Assembly', 6: 'Fixups', 7: 'Debug', 8: 'IPX', 9: 'DLL (import)',
      10: 'Static lib (VC)', 13: 'ImpLib (VC)', 15: 'TLBImp', 17: 'C (ref)', 18: 'VC9+ OpenMP',
      20: 'Resource', 21: 'BASS/Resource', 38: 'VCTools', 41: 'VCTools', 50: 'MSVC (unknown)',
      191: 'MSVC (unknown)', 261: 'MSVC (unknown)',
    };
    return names[id] || `id${id}`;
  };
  const components = [];
  for (let i = start; i + 8 <= idx && components.length < 128; i += 8) {
    const dec = (buf.readUInt32LE(i) ^ xorKey) >>> 0;
    const count = (buf.readUInt32LE(i + 4) ^ xorKey) >>> 0;
    const rawId = (dec >> 16) & 0xffff;
    const rawVer = dec & 0xffff;
    if (count === 0 || count > 0x200000) break;
    components.push({
      id: rawId,
      idName: compId(rawId),
      version: `0x${rawVer.toString(16)}`,
      build: rawVer,
      count,
    });
  }
  const blockStart = dansOff >= 0 ? dansOff : Math.max(0, start - 8);
  return {
    offset: blockStart,
    richOffset: idx,
    xorKey: `0x${xorKey.toString(16)}`,
    toolCount: components.length,
    components,
    hash: crypto.createHash('md5').update(buf.subarray(blockStart, idx + 8)).digest('hex'),
  };
}

function computeOverlay(buf, sections, optionalHeader) {
  let end = optionalHeader.sizeOfHeaders || 0;
  for (const s of sections) end = Math.max(end, s.pointerToRawData + s.sizeOfRawData);
  const size = buf.length - end;
  if (size <= 0) return { present: false, offset: end, size: 0 };
  return {
    present: true,
    offset: end,
    size,
    entropy: entropyOf(buf, end, buf.length),
    preview: hexBytes(buf.subarray(end, end + 32)),
  };
}

// VS_VERSIONINFO tree:
//   VS_VERSION_INFO (wType=0, value = VS_FIXEDFILEINFO, 52 bytes)
//     StringFileInfo (wType=1, no value)
//       <StringTable "040904E4"> (wType=1, no value)
//         <String "ProductName"> (wValueLength = words incl. terminator)
//     VarFileInfo
//       <Var "Translation"> (wType=0, wValueLength = bytes)
// Every value and every child node starts on a 4-byte boundary relative to the
// resource start.
function parseFixedFileInfo(buf, p, end) {
  if (p + 52 > end) return null;
  const signature = buf.readUInt32LE(p);
  if (signature !== 0xfeef04bd) return null;
  const hi = (v) => (v >>> 16) & 0xffff;
  const lo = (v) => v & 0xffff;
  const fvMS = buf.readUInt32LE(p + 8);
  const fvLS = buf.readUInt32LE(p + 12);
  const pvMS = buf.readUInt32LE(p + 16);
  const pvLS = buf.readUInt32LE(p + 20);
  const flags = buf.readUInt16LE(p + 30);
  const FILE_FLAGS = { 1: 'DEBUG', 2: 'PRERELEASE', 4: 'PATCHED', 8: 'PRIVATE_BUILD', 16: 'INFO_INFERRED', 32: 'SPECIAL_BUILD' };
  const FILE_TYPES = { 1: 'APP', 2: 'DLL', 3: 'DRV', 4: 'FONT', 5: 'FDEVICE', 7: 'STATIC_LIB', 9: 'HELP', 10: 'PROTOCOLS' };
  const FILE_OS = { 1: 'UNKNOWN', 2: 'DOS', 3: 'OS2', 4: 'WIN_NT', 7: 'WIN95', 0x10000: 'WIN32s' };
  const os = buf.readUInt32LE(p + 32);
  const type = buf.readUInt16LE(p + 36);
  return {
    signature: `0x${signature.toString(16)}`,
    structVersion: `0x${buf.readUInt32LE(p + 4).toString(16)}`,
    fileVersionMS: fvMS,
    fileVersionLS: fvLS,
    productVersionMS: pvMS,
    productVersionLS: pvLS,
    fileVersion: `${hi(fvMS)}.${lo(fvMS)}.${hi(fvLS)}.${lo(fvLS)}`,
    productVersion: `${hi(pvMS)}.${lo(pvMS)}.${hi(pvLS)}.${lo(pvLS)}`,
    fileVersionMajor: hi(fvMS),
    fileVersionMinor: lo(fvMS),
    fileVersionBuild: hi(fvLS),
    fileVersionPrivate: lo(fvLS),
    productVersionMajor: hi(pvMS),
    productVersionMinor: lo(pvMS),
    productVersionBuild: hi(pvLS),
    productVersionPrivate: lo(pvLS),
    fileFlagsMask: `0x${buf.readUInt16LE(p + 28).toString(16)}`,
    fileFlags: `0x${flags.toString(16)}`,
    fileFlagNames: Object.keys(FILE_FLAGS).filter((k) => flags & Number(k)).map((k) => FILE_FLAGS[k]),
    fileOS: `0x${os.toString(16)}`,
    fileOSName: FILE_OS[os] || `0x${os.toString(16)}`,
    fileType: `0x${type.toString(16)}`,
    fileTypeName: FILE_TYPES[type] || String(type),
    fileSubtype: `0x${buf.readUInt32LE(p + 40).toString(16)}`,
    fileDate: `${buf.readUInt32LE(p + 44)}.${buf.readUInt32LE(p + 48)}`,
  };
}

function parseVersionInfoBlock(buf, start, size) {
  const out = { fixedFileInfo: null, keys: {}, vars: {} };
  const end = Math.min(buf.length, start + size);
  if (end - start < 6) return null;

  const readName = (from, limit) => {
    let p = from;
    let name = '';
    while (p + 1 < limit) {
      const ch = buf.readUInt16LE(p);
      p += 2;
      if (ch === 0) break;
      name += String.fromCharCode(ch);
    }
    return [name, (p + 3) & ~3];
  };
  const readText = (from, words, limit) => {
    let s = '';
    for (let k = 0; k < words; k++) {
      if (from + k * 2 + 2 > limit) break;
      const ch = buf.readUInt16LE(from + k * 2);
      if (ch === 0) break;
      s += String.fromCharCode(ch);
    }
    return s;
  };

  const walk = (pos, depth) => {
    if (depth > 8 || pos + 6 > end) return;
    const len = buf.readUInt16LE(pos);
    const valueLen = buf.readUInt16LE(pos + 2);
    const type = buf.readUInt16LE(pos + 4);
    if (len < 6 || pos + len > end) return;
    const nodeEnd = Math.min(pos + len, end);
    const [name, valueStart] = readName(pos + 6, nodeEnd);
    let p = valueStart;

    if (depth === 0 || name === 'VS_VERSION_INFO') {
      const fixed = parseFixedFileInfo(buf, p, end);
      if (fixed && !out.fixedFileInfo) out.fixedFileInfo = fixed;
      p += valueLen > 0 ? Math.min(valueLen, 52) : 52;
      p = (p + 3) & ~3;
    } else if (type === 1 && valueLen > 0) {
      const text = readText(p, valueLen, end);
      if (name) out.keys[name] = text;
      p += valueLen * 2;
      p = (p + 3) & ~3;
    } else if (type === 0 && valueLen > 0) {
      if (name && p + valueLen <= end) {
        const words = [];
        for (let k = 0; k + 2 <= valueLen; k += 2) words.push(buf.readUInt16LE(p + k).toString(16).padStart(4, '0'));
        out.vars[name] = { bytes: hexBytes(buf.subarray(p, p + valueLen)), words };
      }
      p += valueLen;
      p = (p + 3) & ~3;
    }

    let c = p;
    while (c + 6 <= nodeEnd) {
      c = (c + 3) & ~3;
      if (c + 6 > nodeEnd) break;
      const clen = buf.readUInt16LE(c);
      if (clen < 6 || c + clen > nodeEnd) break;
      walk(c, depth + 1);
      c += clen;
    }
  };

  try {
    walk(start, 0);
  } catch {
    /* malformed version resource */
  }
  if (!out.fixedFileInfo && !Object.keys(out.keys).length && !Object.keys(out.vars).length) return null;
  return out;
}

function readVersionInfo(buf, offOf, resources) {
  const hit = resources && Array.isArray(resources.entries)
    ? resources.entries.find((e) => e.typeId === 16 || e.type === 'VERSION')
    : null;
  if (hit && typeof hit.offset === 'number') {
    const size = hit.size > 0 ? hit.size : 4096;
    const parsed = parseVersionInfoBlock(buf, hit.offset, size);
    if (parsed) return { source: 'resource', resourceRva: hit.rva, resourceOffset: hit.offset, resourceSize: hit.size, ...parsed };
  }
  // Fallback: resource directory may be stripped or malformed; locate the
  // literal UTF-16 "VS_VERSION_INFO" marker and parse backwards 6 bytes.
  const needle = Buffer.from('VS_VERSION_INFO', 'utf16le');
  for (let at = buf.indexOf(needle); at !== -1; at = buf.indexOf(needle, at + 1)) {
    const start = at - 6;
    if (start < 0 || start + 6 > buf.length) continue;
    const len = buf.readUInt16LE(start);
    if (len < 6 || start + len > buf.length) continue;
    const parsed = parseVersionInfoBlock(buf, start, len);
    if (parsed) return { source: 'scan', resourceRva: null, resourceOffset: start, resourceSize: len, ...parsed };
  }
  return null;
}

// ---------------------------------------------------------------- detection

function detectAnomalies(pe) {
  const a = [];
  if (!pe.valid) return a;
  const oh = pe.optionalHeader;
  if (pe.security && pe.security.signed) a.push('Authenticode signature present (directory 4)');
  if (!(oh.dllCharacteristics & 0x0040)) a.push('DYNAMIC_BASE not set: no ASLR');
  if (!(oh.dllCharacteristics & 0x0100)) a.push('NX_COMPAT not set: no DEP');
  if (!(oh.dllCharacteristics & 0x4000)) a.push('GUARD_CF not set');
  if (!pe.relocations.present && !pe.is64) a.push('No base relocation table');
  if (pe.fileHeader.numberOfSymbols > 0) a.push(`COFF symbol table present (${pe.fileHeader.numberOfSymbols} symbols)`);
  if (pe.overlay.present && pe.overlay.size > 0x10000) a.push(`Overlay data of ${pe.overlay.size} bytes after the last section`);
  for (const s of pe.sections || []) {
    if (s.executable && s.writable) a.push(`Section ${s.name} is RWX`);
    if (s.entropy > 7.2 && s.sizeOfRawData > 0x1000) a.push(`Section ${s.name}: entropy ${s.entropy} (packed/encrypted?)`);
    if (s.name && !/^[.\x27A-Za-z0-9_]{1,8}$/.test(s.name)) a.push(`Unusual section name ${JSON.stringify(s.name)}`);
    if (s.sizeOfRawData === 0 && s.virtualSize > 0) a.push(`Section ${s.name} has no raw data (uninitialized)`);
    if (s.sizeOfRawData > 0 && s.pointerToRawData + s.sizeOfRawData > pe.size) a.push(`Section ${s.name} raw data runs past EOF`);
  }
  const codeSection = (pe.sections || []).find((s) => s.executable && s.name.toLowerCase() === '.text');
  if (codeSection && codeSection.entropy > 7) a.push(`.text entropy ${codeSection.entropy}`);
  if (pe.imports.dllCount <= 1 && oh.sizeOfImage > 0x200000) a.push('Almost no imports on a large image: probably packed or manually mapped');
  return a;
}

const FLAVOR_TESTS = [
  { name: 'UPX', test: (pe) => (pe.sections || []).some((s) => /^UPX[0-9]?$/.test(s.name)) },
  { name: 'VMProtect', test: (pe) => (pe.sections || []).some((s) => /\.vmp[0-9]/i.test(s.name)) },
  { name: 'Themida/WinLicense', test: (pe) => (pe.sections || []).some((s) => /\.themida|winlicense/i.test(s.name)) },
  { name: 'ASPack', test: (pe) => (pe.sections || []).some((s) => /^(\.aspr|aspack|asprot2)/i.test(s.name)) },
  { name: 'PECompact', test: (pe) => (pe.sections || []).some((s) => /pec[12]/i.test(s.name)) },
  { name: 'Petite', test: (pe) => (pe.sections || []).some((s) => /^petite/i.test(s.name)) },
  { name: 'Enigma', test: (pe) => (pe.sections || []).some((s) => /enigma/i.test(s.name)) },
  { name: 'Armadillo', test: (pe) => (pe.sections || []).some((s) => /\.nicod_/i.test(s.name)) },
  { name: 'mPRESS', test: (pe) => (pe.sections || []).some((s) => /MPRESS[12]/i.test(s.name)) },
  { name: '.NET assembly', test: (pe) => !!(pe.clr && pe.clr.isDotNet) },
  { name: 'Delphi/Borland', test: (pe) => (pe.sections || []).some((s) => s.name === '.itext' || s.name === '.tprss' || s.name === '.BSS') },
  {
    name: 'FreePascal/Lazarus',
    test: (pe) => {
      const names = (pe.sections || []).map((s) => s.name);
      if (names.includes('.ldata') || names.includes('.gnu_debuglink')) return true;
      const fpcish = names.filter((n) => ['.text', '.data', '.rdata', '.bss', '.idata', '.edata', '.didata', '.tls', '.CRT'].includes(n)).length;
      return fpcish >= 4 && !pe.richHeader;
    },
  },
  { name: 'MSVC link.exe', test: (pe) => !!(pe.richHeader && (pe.debug || []).some((d) => /msvc|\.pdb/i.test((d.codeView && d.codeView.pdbPath) || ''))) },
  { name: 'Go', test: (pe) => (pe.sections || []).some((s) => /\.goprod|\.go\.buildinfo|\.elf64rdta/i.test(s.name)) || (pe.debug || []).some((d) => d.typeName === 'GO') },
  { name: 'Rust', test: (pe) => (pe.sections || []).some((s) => /\.rustc/i.test(s.name)) },
  { name: 'PyInstaller', test: (pe) => !!(pe.overlay && pe.overlay.present && pe.overlay.size > 0x10000 && pe.imports.dllCount <= 2) },
  { name: 'Electron/Chromium', test: (pe) => (pe.imports.modules || []).some((m) => /^node\.exe$/i.test(m.dll)) },
  { name: 'Cygwin/MinGW', test: (pe) => (pe.imports.modules || []).some((m) => /cygwin|libgcc|libstdc\+\+/i.test(m.dll)) },
  { name: 'kernel driver', test: (pe) => pe.optionalHeader.subsystem === 1 },
  { name: 'delay-loaded DLLs', test: (pe) => (pe.imports.delay || []).length > 0 },
  { name: 'TLS callbacks', test: (pe) => !!(pe.tls && (pe.tls.callbackCount || 0) > 0) },
];

// Well-known literal markers that packers/protectors leave in the image.
const PACKER_MARKERS = [
  ['UPX!', 'UPX'],
  ['UPX0', 'UPX'],
  ['Nullsoft', 'NSIS'],
  ['.aspack', 'ASPack'],
  ['ASPROT', 'ASPack'],
  ['PECompact2', 'PECompact'],
  ['pec2', 'PECompact'],
  ['MPRESS1', 'mPRESS'],
  ['enigma1', 'Enigma Protector'],
  ['enigma2', 'Enigma Protector'],
  ['VMProtect', 'VMProtect'],
  ['.vmp0', 'VMProtect'],
  ['Themida', 'Themida'],
  ['WinLicense', 'Themida/WinLicense'],
  ['.taz', 'FSG'],
  ['FSG!', 'FSG'],
  ['Petite', 'Petite'],
  ['nSPacK', 'NsPack'],
  ['WWPACK', 'WWPACK'],
  ['_RTL0PP', 'RLPack'],
  ['Armadillo', 'Armadillo'],
  ['.nicod_', 'Armadillo'],
  ['PkLd32', 'PKLite'],
  ['ExeStealth', 'ExeStealth'],
  ['Neolite', 'neolite'],
  ['MoleBox', 'MoleBox'],
  ['pelock', 'PE-Lock'],
  ['tElock', 'tElock'],
  ['SVKP', 'SVKP'],
  ['YodaC', 'Yoda protector'],
  ['YodaPP', 'Yoda protector'],
  ['Obsidium', 'Obsidium'],
  ['ACProtect', 'ACProtect'],
  ['SafeLock', 'SafeLock'],
  ['MPRESS2', 'mPRESS'],
  ['PECompact3', 'PECompact'],
  ['bootconfiG', 'ASPack'],
  ['UPX2', 'UPX'],
  ['.UPX1', 'UPX'],
  ['ASPack2', 'ASPack'],
  ['.telock', 'tElock'],
  ['YodaProtector', 'Yoda protector'],
];

function scanPackMarkers(buf) {
  const found = new Set();
  for (const [tag, name] of PACKER_MARKERS) {
    if (buf.indexOf(Buffer.from(tag, 'latin1')) !== -1) found.add(name);
  }
  return [...found];
}

function detectFlavors(pe, buf) {
  const hits = new Set();
  for (const f of FLAVOR_TESTS) {
    try {
      if (f.test(pe, buf)) hits.add(f.name);
    } catch {
      /* ignore */
    }
  }
  for (const m of pe.packMarkers || []) hits.add(m);
  return [...hits];
}

// ---------------------------------------------------------------- hashing

function hashBytes(buf) {
  return {
    md5: crypto.createHash('md5').update(buf).digest('hex'),
    sha1: crypto.createHash('sha1').update(buf).digest('hex'),
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

function hashFile(filePath, algos = ['md5', 'sha1', 'sha256']) {
  const out = {};
  for (const raw of algos) {
    const a = String(raw).toLowerCase();
    const h = crypto.createHash(a);
    const fd = fs.openSync(filePath, 'r');
    try {
      const chunk = Buffer.alloc(1 << 20);
      let n;
      while ((n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) h.update(chunk.subarray(0, n));
    } finally {
      fs.closeSync(fd);
    }
    out[a] = h.digest('hex');
  }
  return out;
}

/** Mandiant-style imphash. */
function computeImphash(imports) {
  if (!imports || !imports.functions || !imports.functions.length) return null;
  const list = imports.functions.slice(0, 500).map((f) => {
    const dll = String(f.dll || '').toLowerCase();
    const name = f.ordinal ? `ordinal#${f.ordinal}` : String(f.name || '').toLowerCase();
    return `${dll}!${name}`;
  });
  return list.length ? crypto.createHash('md5').update(list.join(',')).digest('hex') : null;
}

// ---------------------------------------------------------------- scanning

function findStrings(buf, opts = {}) {
  const {
    offset = 0,
    length = buf.length - offset,
    min = 4,
    encoding = 'both',
    limit = 300,
    filter = null,
    sections = null,
    sectionName = null,
  } = opts;

  let start = Math.max(0, offset);
  let end = Math.min(buf.length, offset + length);
  if (sectionName && sections) {
    const s = sections.find((x) => String(x.name).toLowerCase() === String(sectionName).toLowerCase());
    if (s) {
      start = s.pointerToRawData;
      end = Math.min(buf.length, s.pointerToRawData + s.sizeOfRawData);
    }
  }
  const needle = filter ? String(filter).toLowerCase() : null;
  const accept = (text) => !needle || text.toLowerCase().includes(needle);
  const results = [];
  const wantAscii = encoding === 'ascii' || encoding === 'both';
  const wantUnicode = encoding === 'utf16' || encoding === 'utf16le' || encoding === 'both';

  if (wantAscii) {
    const re = new RegExp(`[\\x20-\\x7e]{${Math.max(2, min)},}`, 'g');
    const text = buf.subarray(start, end).toString('latin1');
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!accept(m[0])) continue;
      results.push({ offset: start + m.index, encoding: 'ascii', text: m[0] });
      if (results.length >= limit) return results;
    }
  }

  if (wantUnicode && results.length < limit) {
    let i = start + ((start % 2) ? 1 : 0);
    let runStart = -1;
    let run = '';
    for (; i + 1 < end; i += 2) {
      const lo = buf[i];
      const hi = buf[i + 1];
      if (lo >= 0x20 && lo <= 0x7e && hi === 0) {
        if (runStart < 0) runStart = i;
        run += String.fromCharCode(lo);
      } else {
        if (run.length >= min && accept(run)) {
          results.push({ offset: runStart, encoding: 'utf16le', text: run });
          if (results.length >= limit) break;
        }
        run = '';
        runStart = -1;
      }
    }
    if (run.length >= min && accept(run) && results.length < limit) {
      results.push({ offset: runStart, encoding: 'utf16le', text: run });
    }
  }

  if (encoding === 'both') results.sort((a, b) => a.offset - b.offset);
  return results;
}

/** "48 8B ?? C3" -> { bytes:[], mask:[] } */
function parsePattern(pattern) {
  const tokens = String(pattern)
    .trim()
    .replace(/^x?i?:/i, '')
    .split(/[\s,]+/)
    .filter(Boolean);
  const bytes = [];
  const mask = [];
  for (const t of tokens) {
    if (t === '??' || t === '?' || t === '*') {
      bytes.push(0);
      mask.push(false);
      continue;
    }
    const v = parseInt(t.startsWith('0x') ? t.slice(2) : t, 16);
    if (Number.isNaN(v)) throw new Error(`Invalid pattern token "${t}"`);
    bytes.push(v & 0xff);
    mask.push(true);
  }
  if (!bytes.length) throw new Error('Empty byte pattern');
  if (!mask.some(Boolean)) throw new Error('Pattern must contain at least one fixed byte');
  return { bytes, mask };
}

/**
 * Wildcard pattern search over a Buffer.
 * Returns matches with the file offset and, when `sections` is supplied, the
 * section name plus the virtual address (optionally rebased by `imageBase`).
 */
function searchPattern(buf, pattern, opts = {}) {
  const { max = 100, offset = 0, length = buf.length - offset, sections = null, imageBase = 0 } = opts;
  const { bytes, mask } = typeof pattern === 'string' ? parsePattern(pattern) : pattern;
  const anchor = mask.findIndex((m) => m);
  const results = [];
  const end = Math.min(buf.length, offset + length);
  const n = bytes.length;
  outer: for (let i = offset + anchor; i + n - anchor <= end; i++) {
    if (buf[i] !== bytes[anchor]) continue;
    const base = i - anchor;
    for (let j = anchor; j < n; j++) {
      if (!mask[j]) continue;
      if (buf[base + j] !== bytes[j]) continue outer;
    }
    const entry = {
      offset: base,
      offsetHex: `0x${base.toString(16)}`,
      bytes: hexBytes(buf.subarray(base, base + n)),
    };
    if (sections) {
      const s = sections.find(
        (x) => base >= x.pointerToRawData && base < x.pointerToRawData + Math.max(x.sizeOfRawData, 1)
      );
      if (s) {
        entry.section = s.name;
        entry.rva = s.virtualAddress + (base - s.pointerToRawData);
        entry.rvaHex = `0x${entry.rva.toString(16)}`;
        if (imageBase) entry.address = `0x${(imageBase + entry.rva).toString(16)}`;
      }
    }
    results.push(entry);
    if (results.length >= max) break;
  }
  return results;
}

/** Sliding-window entropy scan to locate packed / encrypted blobs. */
function entropyScan(buf, opts = {}) {
  const {
    window = 0x1000,
    step = 0x1000,
    threshold = 7.0,
    offset = 0,
    length = buf.length - offset,
    maxBlocks = 200,
  } = opts;
  const end = Math.min(buf.length, offset + length);
  const blocks = [];
  let sum = 0;
  let count = 0;
  for (let i = offset; i + window <= end; i += step) {
    const e = entropyOf(buf, i, i + window);
    sum += e;
    count++;
    if (e >= threshold) {
      const last = blocks[blocks.length - 1];
      if (last && last.offset + last.size === i) last.size += window;
      else blocks.push({ offset: i, offsetHex: `0x${i.toString(16)}`, size: window, entropy: e });
    }
  }
  return {
    windows: count,
    average: count ? Math.round((sum / count) * 10000) / 10000 : 0,
    overall: entropyOf(buf, offset, end),
    threshold,
    windowSize: window,
    step,
    blocks: blocks.slice(0, maxBlocks),
    blockCount: blocks.length,
  };
}

function hexdump(buf, offset = 0, length = 256) {
  const start = Math.max(0, Math.min(offset, buf.length));
  const end = Math.min(buf.length, start + length);
  const lines = [];
  for (let i = start; i < end; i += 16) {
    const slice = buf.subarray(i, Math.min(i + 16, end));
    const hexPart = Array.from(slice)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ')
      .padEnd(47, ' ');
    const ascii = Array.from(slice)
      .map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.'))
      .join('');
    lines.push(`${i.toString(16).padStart(8, '0')}  ${hexPart}  |${ascii}|`);
  }
  return lines.join('\n');
}

module.exports = {
  parsePE,
  entropyOf,
  entropyScan,
  hashBytes,
  hashFile,
  computeImphash,
  findStrings,
  parsePattern,
  searchPattern,
  hexdump,
  readCString,
  rvaToOffset,
  scanPackMarkers,
  SUBSYSTEMS,
  DLL_CHARACTERISTICS,
  SECTION_CHARACTERISTICS,
  FILE_CHARACTERISTICS,
  MACHINE_TYPES,
  DATA_DIRECTORY_NAMES,
  RESOURCE_TYPES,
  RT_NAME,
  PACKER_MARKERS,
};
