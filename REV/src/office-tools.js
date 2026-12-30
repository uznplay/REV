'use strict';

/**
 * Zero-dependency Microsoft Office & TXT MCP tools for REV 2.
 * Teacher-ready formatting:
 *  - Word (.docx): Unified Times New Roman, Vietnamese standard margins, generous line/paragraph
 *    spacing, styled tables, native OpenXML Math (OMML) equations, lossless append & safe replace.
 *  - PowerPoint (.pptx): Modern 16:9 themes (ocean/emerald/slate/warm), unified Times New Roman,
 *    automatic 2-column layout with embedded images (local path OR URL download!), native OMML
 *    equations, slide transitions (<p:transition>), and multi-shape entrance animations (<p:timing>).
 *  - Excel (.xlsx, .csv): Times New Roman, bold styled header, auto-width, real <f> formulas,
 *    and Unicode math symbols from $...$.
 *  - TXT (.txt, .md, .log): quick append helper.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { latexToOmml, splitMathSegments, renderUnicodeMathInText } = require('./office-math');

const DEFAULT_FONT = 'Times New Roman';

const PPTX_THEMES = {
  ocean: { primary: '1E3A8A', accent: '0284C7', bg: 'F8FAFC', text: '0F172A', muted: '64748B', titleText: 'FFFFFF', bar: '38BDF8' },
  emerald: { primary: '065F46', accent: '10B981', bg: 'F0FDF4', text: '064E3B', muted: '4B5563', titleText: 'FFFFFF', bar: '34D399' },
  slate: { primary: '1E293B', accent: '6366F1', bg: 'F8FAFC', text: '0F172A', muted: '64748B', titleText: 'FFFFFF', bar: '818CF8' },
  warm: { primary: '7C2D12', accent: 'EA580C', bg: 'FFFBEB', text: '1C1917', muted: '57534E', titleText: 'FFFFFF', bar: 'FB923C' },
};

function xmlEsc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnesc(str) {
  return String(str ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

function runPs(script) {
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024 }
  );
}

function psQ(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  runPs(
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
    `if (Test-Path ${psQ(destDir)}) { Remove-Item -Recurse -Force ${psQ(destDir)} }; ` +
    `[System.IO.Compression.ZipFile]::ExtractToDirectory(${psQ(zipPath)}, ${psQ(destDir)})`
  );
}

function createZip(srcDir, zipPath) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  // Write explicit forward-slash ('/') ZIP entry paths so strict OOXML readers
  // (Microsoft Office, WPS Office, LibreOffice) NEVER show a "Repair" warning!
  runPs(
    `Add-Type -AssemblyName System.IO.Compression; ` +
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
    `$src = (Resolve-Path ${psQ(srcDir)}).Path.TrimEnd('\\','/'); ` +
    `$zip = [System.IO.Compression.ZipFile]::Open(${psQ(zipPath)}, [System.IO.Compression.ZipArchiveMode]::Create); ` +
    `try { ` +
    `  Get-ChildItem -Path $src -Recurse -File | ForEach-Object { ` +
    `    $rel = $_.FullName.Substring($src.Length + 1).Replace('\\','/'); ` +
    `    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null ` +
    `  } ` +
    `} finally { $zip.Dispose() }`
  );
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-office-'));
  try {
    return fn(dir);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-office-'));
  try {
    return await fn(dir);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
  }
}

function writeFiles(root, filesMap) {
  for (const [rel, content] of Object.entries(filesMap)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (Buffer.isBuffer(content)) fs.writeFileSync(full, content);
    else fs.writeFileSync(full, content, 'utf8');
  }
}

// ---------------------------------------------------------------------------
// CSV helpers
// ---------------------------------------------------------------------------
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') { cell += '"'; i += 1; }
      else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\r' && next === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i += 1; }
      else if (ch === '\n' || ch === '\r') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

function formatCsv(rows) {
  return rows
    .map((r) =>
      r.map((v) => {
        const s = String(v ?? '');
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      }).join(',')
    )
    .join('\r\n');
}

// ---------------------------------------------------------------------------
// Excel (.xlsx) helpers — styled Times New Roman + formulas + Unicode math
// ---------------------------------------------------------------------------
function colToIdx(ref) {
  const letters = String(ref || '').replace(/\d+/g, '').toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) idx = idx * 26 + (letters.charCodeAt(i) - 64);
  return Math.max(0, idx - 1);
}

function idxToCol(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function readXlsx(filePath, { sheet, maxRows = 200 } = {}) {
  return withTempDir((dir) => {
    extractZip(filePath, dir);
    const wbXml = fs.existsSync(path.join(dir, 'xl/workbook.xml'))
      ? fs.readFileSync(path.join(dir, 'xl/workbook.xml'), 'utf8')
      : '';
    const sheetNames = [];
    const sheetRe = /<sheet\b[^>]*name="([^"]+)"[^>]*\/?>/gi;
    let sm;
    while ((sm = sheetRe.exec(wbXml))) sheetNames.push(xmlUnesc(sm[1]));

    const ssPath = path.join(dir, 'xl/sharedStrings.xml');
    const shared = [];
    if (fs.existsSync(ssPath)) {
      const ssXml = fs.readFileSync(ssPath, 'utf8');
      const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
      let sim;
      while ((sim = siRe.exec(ssXml))) {
        const parts = [];
        const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi;
        let tm;
        while ((tm = tRe.exec(sim[1]))) parts.push(xmlUnesc(tm[1]));
        shared.push(parts.join(''));
      }
    }

    let sheetIdx = 1;
    if (sheet !== undefined && sheet !== null && String(sheet).trim() !== '') {
      const asNum = Number(sheet);
      if (Number.isInteger(asNum) && asNum >= 1) sheetIdx = asNum;
      else {
        const found = sheetNames.findIndex((n) => n.toLowerCase() === String(sheet).toLowerCase());
        if (found !== -1) sheetIdx = found + 1;
      }
    }

    const sheetPath = path.join(dir, `xl/worksheets/sheet${sheetIdx}.xml`);
    if (!fs.existsSync(sheetPath)) {
      throw new Error(`Sheet ${sheetIdx} not found. Available sheets: ${sheetNames.join(', ') || 'none'}`);
    }
    const xml = fs.readFileSync(sheetPath, 'utf8');
    const rows = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
    let rm;
    while ((rm = rowRe.exec(xml)) && rows.length < maxRows) {
      const cells = [];
      const cRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
      let cm;
      while ((cm = cRe.exec(rm[1]))) {
        const attrs = cm[1];
        const body = cm[2];
        const rAttr = (attrs.match(/\br="([^"]+)"/i) || [])[1] || '';
        const tAttr = (attrs.match(/\bt="([^"]+)"/i) || [])[1] || '';
        const col = rAttr ? colToIdx(rAttr) : cells.length;
        let val = '';
        if (tAttr === 'inlineStr') {
          const tParts = [];
          const tr = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi;
          let tm;
          while ((tm = tr.exec(body))) tParts.push(xmlUnesc(tm[1]));
          val = tParts.join('');
        } else {
          const fm = body.match(/<f[^>]*>([\s\S]*?)<\/f>/i);
          const vm = body.match(/<v[^>]*>([\s\S]*?)<\/v>/i);
          if (vm) {
            const raw = xmlUnesc(vm[1]);
            val = tAttr === 's' ? (shared[Number(raw)] ?? raw) : (tAttr === 'b' ? (raw === '1') : raw);
          } else if (fm) {
            val = `=${xmlUnesc(fm[1])}`;
          }
        }
        while (cells.length < col) cells.push('');
        cells[col] = val;
      }
      rows.push(cells);
    }
    return {
      path: filePath,
      sheets: sheetNames.length ? sheetNames : [`Sheet${sheetIdx}`],
      activeSheet: sheetNames[sheetIdx - 1] || `Sheet${sheetIdx}`,
      rowCount: rows.length,
      rows,
    };
  });
}

function normalizeRowsInput(rows) {
  if (!Array.isArray(rows) || !rows.length) return [];
  if (Array.isArray(rows[0])) return rows.map((r) => (Array.isArray(r) ? r : [r]));
  if (typeof rows[0] === 'object' && rows[0] !== null) {
    const headers = [...new Set(rows.flatMap((o) => Object.keys(o || {})))];
    return [headers, ...rows.map((o) => headers.map((h) => (o && o[h] !== undefined ? o[h] : '')))];
  }
  return rows.map((v) => [v]);
}

function writeXlsx(filePath, { sheetName = 'Sheet1', rows = [], append = false, font = DEFAULT_FONT } = {}) {
  let finalRows = normalizeRowsInput(rows);
  if (append && fs.existsSync(filePath)) {
    const existing = readXlsx(filePath, { maxRows: 50000 }).rows || [];
    const newData = Array.isArray(rows) && rows.length && typeof rows[0] === 'object' && !Array.isArray(rows[0]) && existing.length
      ? normalizeRowsInput(rows).slice(1)
      : finalRows;
    finalRows = [...existing, ...newData];
  }

  // Compute comfortable auto-width per column
  const colWidths = [];
  for (const row of finalRows) {
    row.forEach((v, ci) => {
      const len = String(v && typeof v === 'object' ? (v.formula || '') : (v ?? '')).length;
      colWidths[ci] = Math.min(48, Math.max(colWidths[ci] || 12, len + 5));
    });
  }
  const colsXml = colWidths.length
    ? `<cols>${colWidths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    : '';

  const cleanSheet = String(sheetName || 'Sheet1').replace(/[:\\/?*\[\]]/g, '').slice(0, 31) || 'Sheet1';
  const rowsXml = finalRows.map((row, ri) => {
    const rNum = ri + 1;
    const isHeader = ri === 0;
    const sAttr = isHeader ? ' s="1"' : ' s="2"';
    const htAttr = isHeader ? ' ht="26" customHeight="1"' : ' ht="22" customHeight="1"';
    const cellsXml = row.map((val, ci) => {
      const ref = `${idxToCol(ci)}${rNum}`;
      if (val && typeof val === 'object' && typeof val.formula === 'string') {
        return `<c r="${ref}"${sAttr}><f>${xmlEsc(val.formula.replace(/^=/, ''))}</f></c>`;
      }
      if (typeof val === 'string' && val.startsWith('=') && val.length > 1) {
        return `<c r="${ref}"${sAttr}><f>${xmlEsc(val.slice(1))}</f></c>`;
      }
      if (typeof val === 'number' && Number.isFinite(val)) {
        return `<c r="${ref}"${sAttr}><v>${val}</v></c>`;
      }
      if (typeof val === 'boolean') {
        return `<c r="${ref}"${sAttr} t="b"><v>${val ? 1 : 0}</v></c>`;
      }
      const displayStr = renderUnicodeMathInText(String(val ?? ''));
      return `<c r="${ref}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${xmlEsc(displayStr)}</t></is></c>`;
    }).join('');
    return `<row r="${rNum}"${htAttr}>${cellsXml}</row>`;
  }).join('');

  withTempDir((dir) => {
    writeFiles(dir, {
      '[Content_Types].xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '</Types>',
      '_rels/.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
      'xl/workbook.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        `<sheets><sheet name="${xmlEsc(cleanSheet)}" sheetId="1" r:id="rId1"/></sheets>` +
        '</workbook>',
      'xl/_rels/workbook.xml.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>',
      'xl/styles.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        `<fonts count="2"><font><sz val="12"/><name val="${xmlEsc(font)}"/></font><font><b/><sz val="12"/><color rgb="FFFFFFFF"/><name val="${xmlEsc(font)}"/></font></fonts>` +
        '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1E3A8A"/></patternFill></fill></fills>' +
        '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="3">' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
        '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>' +
        '</cellXfs>' +
        '</styleSheet>',
      'xl/worksheets/sheet1.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        `${colsXml}<sheetData>${rowsXml}</sheetData>` +
        '</worksheet>',
    });
    createZip(dir, filePath);
  });
  return { ok: true, path: filePath, sheet: cleanSheet, rowsWritten: finalRows.length };
}

// ---------------------------------------------------------------------------
// Word (.docx) helpers — Times New Roman, clean margins, airy spacing, lossless append
// ---------------------------------------------------------------------------
function readDocx(filePath, { maxChars = 20000 } = {}) {
  return withTempDir((dir) => {
    extractZip(filePath, dir);
    const docPath = path.join(dir, 'word/document.xml');
    if (!fs.existsSync(docPath)) throw new Error('Invalid .docx file (missing word/document.xml).');
    const xml = fs.readFileSync(docPath, 'utf8');
    const paragraphs = [];
    const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gi;
    let pm;
    while ((pm = pRe.exec(xml))) {
      const parts = [];
      const tRe = /<(?:w|m):t(?:\s[^>]*)?>([\s\S]*?)<\/(?:w|m):t>/gi;
      let tm;
      while ((tm = tRe.exec(pm[1]))) parts.push(xmlUnesc(tm[1]));
      const line = parts.join('');
      if (line.trim() || paragraphs.length) paragraphs.push(line);
    }
    const fullText = paragraphs.join('\n');
    return {
      path: filePath,
      paragraphCount: paragraphs.length,
      truncated: fullText.length > maxChars,
      text: fullText.slice(0, maxChars),
      paragraphs: paragraphs.slice(0, 500),
    };
  });
}

function rFontsXml(font = DEFAULT_FONT) {
  const f = xmlEsc(font);
  return `<w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:cs="${f}" w:eastAsia="${f}"/>`;
}

function makeDocxRunXml(text, rPrXml = '', font = DEFAULT_FONT) {
  return `<w:r><w:rPr>${rFontsXml(font)}${rPrXml}</w:rPr><w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`;
}

function makeDocxInlineContentXml(rawText, rPrXml = '', font = DEFAULT_FONT) {
  const segs = splitMathSegments(rawText);
  if (!segs.length) return makeDocxRunXml('', rPrXml, font);
  return segs.map((seg) => {
    if (seg.kind === 'math' || seg.kind === 'display_math') {
      return latexToOmml(seg.value);
    }
    return makeDocxRunXml(seg.value, rPrXml, font);
  }).join('');
}

function makeDocxParagraphXml(item, font = DEFAULT_FONT) {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) {
      return `<w:p><w:pPr><w:spacing w:before="160" w:after="160" w:line="320" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr><m:oMathPara>${latexToOmml(trimmed.slice(2, -2))}</m:oMathPara></w:p>`;
    }
    return `<w:p><w:pPr><w:spacing w:before="60" w:after="120" w:line="324" w:lineRule="auto"/></w:pPr>${makeDocxInlineContentXml(item, '<w:sz w:val="26"/><w:szCs w:val="26"/>', font)}</w:p>`;
  }
  const type = String(item?.type || 'p').toLowerCase();
  if (type === 'math') {
    const latex = String(item?.latex ?? item?.text ?? '');
    if (item?.inline) {
      return `<w:p><w:pPr><w:spacing w:before="80" w:after="100" w:line="320" w:lineRule="auto"/></w:pPr>${latexToOmml(latex)}</w:p>`;
    }
    return `<w:p><w:pPr><w:spacing w:before="160" w:after="180" w:line="320" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr><m:oMathPara>${latexToOmml(latex)}</m:oMathPara></w:p>`;
  }
  if (type === 'spacer') {
    return '<w:p><w:pPr><w:spacing w:before="0" w:after="120"/></w:pPr></w:p>';
  }
  if (type === 'pagebreak') {
    return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
  }
  if (type === 'options') {
    // Borderless evenly spaced multiple-choice grid (A/B/C/D) — standard Vietnamese exam format!
    const items = Array.isArray(item?.items) ? item.items : (Array.isArray(item?.options) ? item.options : []);
    const cols = Number(item?.columns) === 4 ? 4 : 2;
    const totalW = 9350;
    const colW = Math.floor(totalW / cols);
    const noBorders =
      '<w:tblBorders>' +
      '<w:top w:val="none" w:sz="0" w:space="0" w:color="auto"/>' +
      '<w:left w:val="none" w:sz="0" w:space="0" w:color="auto"/>' +
      '<w:bottom w:val="none" w:sz="0" w:space="0" w:color="auto"/>' +
      '<w:right w:val="none" w:sz="0" w:space="0" w:color="auto"/>' +
      '<w:insideH w:val="none" w:sz="0" w:space="0" w:color="auto"/>' +
      '<w:insideV w:val="none" w:sz="0" w:space="0" w:color="auto"/>' +
      '</w:tblBorders>';
    const tblPr = `<w:tblPr><w:tblW w:w="${totalW}" w:type="dxa"/><w:tblLayout w:type="fixed"/>${noBorders}</w:tblPr>`;
    const rowsXml = [];
    for (let i = 0; i < items.length; i += cols) {
      const cells = [];
      for (let c = 0; c < cols; c++) {
        const val = items[i + c] !== undefined ? String(items[i + c]) : '';
        cells.push(
          `<w:tc><w:tcPr><w:tcW w:w="${colW}" w:type="dxa"/>` +
          '<w:tcMar><w:top w:w="50" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tcMar>' +
          `</w:tcPr><w:p><w:pPr><w:spacing w:before="20" w:after="40" w:line="300" w:lineRule="auto"/></w:pPr>${makeDocxInlineContentXml(val, '<w:sz w:val="26"/><w:szCs w:val="26"/>', font)}</w:p></w:tc>`
        );
      }
      rowsXml.push(`<w:tr>${cells.join('')}</w:tr>`);
    }
    return `<w:tbl>${tblPr}${rowsXml.join('')}</w:tbl>`;
  }
  if (type === 'table') {
    const headers = Array.isArray(item?.headers) ? item.headers : [];
    const rows = Array.isArray(item?.rows) ? item.rows : [];
    const borderless = Boolean(item?.borderless);
    const colCount = Math.max(headers.length, ...rows.map((r) => (Array.isArray(r) ? r.length : 1)), 1);
    const totalW = 9350; // fits inside Vietnamese A4 margins (2.5cm left, 2.0cm right)
    const colW = Math.floor(totalW / colCount);
    const mkCell = (cellVal, isHead) => {
      const shd = isHead && !borderless ? '<w:shd w:val="clear" w:color="auto" w:fill="E8EEF7"/>' : '';
      const rPr = isHead
        ? '<w:b/><w:color w:val="1E3A8A"/><w:sz w:val="24"/><w:szCs w:val="24"/>'
        : '<w:sz w:val="24"/><w:szCs w:val="24"/>';
      const jc = isHead && !borderless ? '<w:jc w:val="center"/>' : '';
      return (
        `<w:tc><w:tcPr><w:tcW w:w="${colW}" w:type="dxa"/>${shd}` +
        '<w:tcMar><w:top w:w="90" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar>' +
        `<w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:before="30" w:after="30" w:line="290" w:lineRule="auto"/>${jc}</w:pPr>${makeDocxInlineContentXml(String(cellVal ?? ''), rPr, font)}</w:p></w:tc>`
      );
    };
    const headXml = headers.length ? `<w:tr>${headers.map((h) => mkCell(h, true)).join('')}</w:tr>` : '';
    const bodyRowsXml = rows.map((r) => `<w:tr>${(Array.isArray(r) ? r : [r]).map((c) => mkCell(c, false)).join('')}</w:tr>`).join('');
    const bordersXml = borderless
      ? '<w:tblBorders><w:top w:val="none" w:sz="0" w:color="auto"/><w:left w:val="none" w:sz="0" w:color="auto"/><w:bottom w:val="none" w:sz="0" w:color="auto"/><w:right w:val="none" w:sz="0" w:color="auto"/><w:insideH w:val="none" w:sz="0" w:color="auto"/><w:insideV w:val="none" w:sz="0" w:color="auto"/></w:tblBorders>'
      : '<w:tblBorders><w:top w:val="single" w:sz="6" w:color="94A3B8"/><w:left w:val="single" w:sz="6" w:color="94A3B8"/><w:bottom w:val="single" w:sz="6" w:color="94A3B8"/><w:right w:val="single" w:sz="6" w:color="94A3B8"/><w:insideH w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideV w:val="single" w:sz="4" w:color="CBD5E1"/></w:tblBorders>';
    const tblPr = `<w:tblPr><w:tblW w:w="${totalW}" w:type="dxa"/><w:tblLayout w:type="fixed"/>${bordersXml}</w:tblPr>`;
    return `<w:tbl>${tblPr}${headXml}${bodyRowsXml}</w:tbl><w:p><w:pPr><w:spacing w:before="0" w:after="100"/></w:pPr></w:p>`;
  }
  const txt = String(item?.text ?? '');
  if (type === 'h1') {
    return `<w:p><w:pPr><w:spacing w:before="120" w:after="200" w:line="320" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>${makeDocxInlineContentXml(txt, '<w:b/><w:color w:val="1B365D"/><w:sz w:val="32"/><w:szCs w:val="32"/>', font)}</w:p>`;
  }
  if (type === 'h2') {
    return `<w:p><w:pPr><w:spacing w:before="240" w:after="100" w:line="320" w:lineRule="auto"/><w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="CBD5E1"/></w:pBdr></w:pPr>${makeDocxInlineContentXml(txt, '<w:b/><w:color w:val="1E3A8A"/><w:sz w:val="28"/><w:szCs w:val="28"/>', font)}</w:p>`;
  }
  if (type === 'bullet') {
    return `<w:p><w:pPr><w:ind w:left="480" w:hanging="240"/><w:spacing w:before="40" w:after="90" w:line="312" w:lineRule="auto"/></w:pPr>${makeDocxInlineContentXml(`•  ${txt}`, '<w:sz w:val="26"/><w:szCs w:val="26"/>', font)}</w:p>`;
  }
  return `<w:p><w:pPr><w:spacing w:before="60" w:after="120" w:line="324" w:lineRule="auto"/></w:pPr>${makeDocxInlineContentXml(txt, '<w:sz w:val="26"/><w:szCs w:val="26"/>', font)}</w:p>`;
}

function writeDocx(filePath, { title, paragraphs = [], append = false, font = DEFAULT_FONT } = {}) {
  const items = Array.isArray(paragraphs) ? [...paragraphs] : [];
  if (title) items.unshift({ type: 'h1', text: title });
  const newBodyXml = items.map((it) => makeDocxParagraphXml(it, font)).join('');

  // Lossless append: preserve ALL existing XML (equations, tables, images, styles)!
  if (append && fs.existsSync(filePath)) {
    return withTempDir((dir) => {
      extractZip(filePath, dir);
      const docPath = path.join(dir, 'word/document.xml');
      if (!fs.existsSync(docPath)) throw new Error('Invalid .docx file (missing word/document.xml).');
      let xml = fs.readFileSync(docPath, 'utf8');
      if (!xml.includes('xmlns:m=')) {
        xml = xml.replace('<w:document ', '<w:document xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" ');
      }
      if (xml.includes('<w:sectPr')) {
        xml = xml.replace(/<w:sectPr\b/, `${newBodyXml}<w:sectPr`);
      } else {
        xml = xml.replace('</w:body>', `${newBodyXml}</w:body>`);
      }
      fs.writeFileSync(docPath, xml, 'utf8');
      createZip(dir, filePath);
      return { ok: true, path: filePath, appended: items.length, mode: 'lossless_append' };
    });
  }

  // A4 portrait with Vietnamese standard margins: Left 2.5cm (1417), Right 2.0cm (1134), Top/Bottom 1.8cm (1020)
  const bodyXml = newBodyXml +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1020" w:right="1134" w:bottom="1020" w:left="1417" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>';

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:docDefaults><w:rPrDefault><w:rPr>${rFontsXml(font)}<w:sz w:val="26"/><w:szCs w:val="26"/><w:lang w:val="vi-VN"/></w:rPr></w:rPrDefault>` +
    '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="324" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
    '</w:styles>';

  withTempDir((dir) => {
    writeFiles(dir, {
      '[Content_Types].xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
        '</Types>',
      '_rels/.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
      'word/_rels/document.xml.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>',
      'word/styles.xml': stylesXml,
      'word/document.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
        'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">' +
        `<w:body>${bodyXml}</w:body>` +
        '</w:document>',
    });
    createZip(dir, filePath);
  });
  return { ok: true, path: filePath, font, paragraphsWritten: items.length };
}

function replaceInDocx(filePath, find, replace) {
  return withTempDir((dir) => {
    extractZip(filePath, dir);
    const docPath = path.join(dir, 'word/document.xml');
    if (!fs.existsSync(docPath)) throw new Error('Invalid .docx file (missing word/document.xml).');
    const xml = fs.readFileSync(docPath, 'utf8');
    const needle = xmlEsc(find);
    const repl = xmlEsc(replace);
    let count = 0;
    const updated = xml.replace(/<(w|m):t(\s[^>]*)?>([\s\S]*?)<\/\1:t>/gi, (full, ns, attrs, inner) => {
      if (!inner.includes(needle)) return full;
      const parts = inner.split(needle);
      count += parts.length - 1;
      return `<${ns}:t${attrs || ''}>${parts.join(repl)}</${ns}:t>`;
    });
    fs.writeFileSync(docPath, updated, 'utf8');
    createZip(dir, filePath);
    return { ok: true, path: filePath, replacements: count };
  });
}

// ---------------------------------------------------------------------------
// PowerPoint (.pptx) helpers — modern themes, images, transitions (incl. Morph),
// and full 4-category in-slide element animations (Entrance / Emphasis / Exit / Motion Path)
// ---------------------------------------------------------------------------
function morphTransitionXml(option = 'byObject') {
  return (
    '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
    '<mc:Choice xmlns:p159="http://schemas.microsoft.com/office/powerpoint/2015/09/main" Requires="p159">' +
    '<p:transition spd="med"><p:extLst>' +
    '<p:ext uri="{D2B54270-36DE-454F-A44D-10C8B84E32D6}">' +
    `<p159:morph option="${option}"/>` +
    '</p:ext></p:extLst></p:transition>' +
    '</mc:Choice>' +
    '<mc:Fallback><p:transition spd="med"><p:fade/></p:transition></mc:Fallback>' +
    '</mc:AlternateContent>'
  );
}

const TRANSITION_XML = {
  fade: '<p:transition spd="med"><p:fade/></p:transition>',
  push: '<p:transition spd="med"><p:push dir="l"/></p:transition>',
  pushright: '<p:transition spd="med"><p:push dir="r"/></p:transition>',
  pushup: '<p:transition spd="med"><p:push dir="u"/></p:transition>',
  pushdown: '<p:transition spd="med"><p:push dir="d"/></p:transition>',
  wipe: '<p:transition spd="med"><p:wipe dir="r"/></p:transition>',
  wipeleft: '<p:transition spd="med"><p:wipe dir="l"/></p:transition>',
  wipeup: '<p:transition spd="med"><p:wipe dir="u"/></p:transition>',
  wipedown: '<p:transition spd="med"><p:wipe dir="d"/></p:transition>',
  split: '<p:transition spd="med"><p:split orient="vert" dir="out"/></p:transition>',
  splithorz: '<p:transition spd="med"><p:split orient="horz" dir="out"/></p:transition>',
  cover: '<p:transition spd="med"><p:cover dir="l"/></p:transition>',
  coverright: '<p:transition spd="med"><p:cover dir="r"/></p:transition>',
  uncover: '<p:transition spd="med"><p:pull dir="l"/></p:transition>',
  randombar: '<p:transition spd="med"><p:randomBar orient="horz"/></p:transition>',
  randombarvert: '<p:transition spd="med"><p:randomBar orient="vert"/></p:transition>',
  zoom: '<p:transition spd="med"><p:zoom dir="in"/></p:transition>',
  zoomout: '<p:transition spd="med"><p:zoom dir="out"/></p:transition>',
  blinds: '<p:transition spd="med"><p:blinds dir="horz"/></p:transition>',
  checker: '<p:transition spd="med"><p:checker dir="horz"/></p:transition>',
  circle: '<p:transition spd="med"><p:circle/></p:transition>',
  diamond: '<p:transition spd="med"><p:diamond/></p:transition>',
  dissolve: '<p:transition spd="med"><p:dissolve/></p:transition>',
  strips: '<p:transition spd="med"><p:strips dir="rd"/></p:transition>',
  wheel: '<p:transition spd="med"><p:wheel spokes="4"/></p:transition>',
  morph: morphTransitionXml('byObject'),
  morphword: morphTransitionXml('byWord'),
  morphchar: morphTransitionXml('byChar'),
  none: '',
};

function getTransitionXml(name = 'fade', advTmMs = 0) {
  const key = String(name || 'none').toLowerCase().replace(/[\s_-]+/g, '');
  let xml = TRANSITION_XML[key];
  if (xml === undefined) xml = TRANSITION_XML.fade;
  if (!xml || !advTmMs || advTmMs <= 0) return xml;
  return xml.replace('<p:transition ', `<p:transition advTm="${Math.round(advTmMs)}" `);
}

const ANIM_PRESETS = {
  // Entrance
  appear: { cat: 'entr', id: 1, subtype: 0, filter: 'fade', dur: 1 },
  fade: { cat: 'entr', id: 10, subtype: 0, filter: 'fade', dur: 550 },
  fly: { cat: 'entr', id: 2, subtype: 4, filter: 'fly', dur: 550 },
  flybottom: { cat: 'entr', id: 2, subtype: 4, filter: 'fly', dur: 550 },
  flyleft: { cat: 'entr', id: 2, subtype: 8, filter: 'fly', dur: 550 },
  flyright: { cat: 'entr', id: 2, subtype: 2, filter: 'fly', dur: 550 },
  flytop: { cat: 'entr', id: 2, subtype: 1, filter: 'fly', dur: 550 },
  wipe: { cat: 'entr', id: 22, subtype: 8, filter: 'wipe(right)', dur: 550 },
  wiperight: { cat: 'entr', id: 22, subtype: 8, filter: 'wipe(right)', dur: 550 },
  wipeleft: { cat: 'entr', id: 22, subtype: 4, filter: 'wipe(left)', dur: 550 },
  wipeup: { cat: 'entr', id: 22, subtype: 1, filter: 'wipe(up)', dur: 550 },
  wipedown: { cat: 'entr', id: 22, subtype: 2, filter: 'wipe(down)', dur: 550 },
  zoom: { cat: 'entr', id: 53, subtype: 0, filter: 'zoom', dur: 500 },
  float: { cat: 'entr', id: 42, subtype: 4, filter: 'fade', dur: 650 },
  split: { cat: 'entr', id: 16, subtype: 21, filter: 'split(inVertical)', dur: 550 },
  wheel: { cat: 'entr', id: 21, subtype: 4, filter: 'wheel(4)', dur: 700 },
  blinds: { cat: 'entr', id: 3, subtype: 10, filter: 'blinds(horizontal)', dur: 550 },
  bounce: { cat: 'entr', id: 26, subtype: 0, filter: 'zoom', dur: 850 },
  swivel: { cat: 'entr', id: 18, subtype: 0, filter: 'zoom', dur: 700 },
  // Emphasis
  spin: { cat: 'emph', id: 8, subtype: 0, kind: 'rot', by: 21600000, dur: 1200 },
  spinccw: { cat: 'emph', id: 8, subtype: 0, kind: 'rot', by: -21600000, dur: 1200 },
  teeter: { cat: 'emph', id: 12, subtype: 0, kind: 'teeter', dur: 900 },
  pulse: { cat: 'emph', id: 26, subtype: 0, kind: 'scale', x: 115000, y: 115000, autoRev: true, dur: 550 },
  growshrink: { cat: 'emph', id: 6, subtype: 0, kind: 'scale', x: 125000, y: 125000, autoRev: false, dur: 650 },
  verticalgrow: { cat: 'emph', id: 6, subtype: 0, kind: 'scale', x: 100000, y: 135000, autoRev: false, dur: 650 },
  growturn: { cat: 'emph', id: 6, subtype: 0, kind: 'rot', by: 10800000, dur: 900 },
  flash: { cat: 'emph', id: 1, subtype: 0, kind: 'flash', dur: 700 },
  blink: { cat: 'emph', id: 1, subtype: 0, kind: 'flash', dur: 900 },
  boldflash: { cat: 'emph', id: 1, subtype: 0, kind: 'scale', x: 108000, y: 108000, autoRev: true, dur: 450 },
  colorpulse: { cat: 'emph', id: 26, subtype: 0, kind: 'scale', x: 112000, y: 112000, autoRev: true, dur: 600 },
  shimmer: { cat: 'emph', id: 9, subtype: 0, kind: 'opacity', val: 0.45, dur: 750 },
  blast: { cat: 'emph', id: 26, subtype: 0, kind: 'scale', x: 135000, y: 135000, autoRev: true, dur: 500 },
  transparency: { cat: 'emph', id: 9, subtype: 0, kind: 'opacity', val: 0.35, dur: 700 },
  waveemph: { cat: 'emph', id: 12, subtype: 0, kind: 'teeter', dur: 1100 },
  fillcolor: { cat: 'emph', id: 7, subtype: 0, kind: 'fillColor', color: 'F59E0B', dur: 700 },
  // Extra Entrance presets matching PowerPoint / WPS full gallery
  expand: { cat: 'entr', id: 53, subtype: 0, filter: 'zoom', dur: 600 },
  compress: { cat: 'entr', id: 53, subtype: 0, filter: 'zoom', dur: 600 },
  riseup: { cat: 'entr', id: 42, subtype: 4, filter: 'fade', dur: 700 },
  ascend: { cat: 'entr', id: 42, subtype: 4, filter: 'fade', dur: 700 },
  descend: { cat: 'entr', id: 42, subtype: 1, filter: 'fade', dur: 700 },
  stretch: { cat: 'entr', id: 16, subtype: 21, filter: 'split(inHorizontal)', dur: 600 },
  dissolve: { cat: 'entr', id: 9, subtype: 0, filter: 'dissolve', dur: 650 },
  checker: { cat: 'entr', id: 5, subtype: 10, filter: 'checkerboard(across)', dur: 650 },
  circle: { cat: 'entr', id: 6, subtype: 16, filter: 'circle(in)', dur: 650 },
  diamond: { cat: 'entr', id: 8, subtype: 16, filter: 'diamond(in)', dur: 650 },
  box: { cat: 'entr', id: 4, subtype: 16, filter: 'box(in)', dur: 650 },
  plus: { cat: 'entr', id: 13, subtype: 16, filter: 'plus(in)', dur: 650 },
  strips: { cat: 'entr', id: 18, subtype: 9, filter: 'strips(downRight)', dur: 650 },
  wedge: { cat: 'entr', id: 20, subtype: 0, filter: 'wedge', dur: 700 },
  pinwheel: { cat: 'entr', id: 21, subtype: 4, filter: 'wheel(4)', dur: 800 },
  spinner: { cat: 'entr', id: 21, subtype: 4, filter: 'wheel(1)', dur: 750 },
  spiralin: { cat: 'entr', id: 26, subtype: 0, filter: 'zoom', dur: 850 },
  curveup: { cat: 'entr', id: 42, subtype: 4, filter: 'fade', dur: 750 },
  glide: { cat: 'entr', id: 2, subtype: 8, filter: 'fly', dur: 750 },
  sling: { cat: 'entr', id: 2, subtype: 8, filter: 'fly', dur: 650 },
  lightspeed: { cat: 'entr', id: 2, subtype: 8, filter: 'fly', dur: 450 },
  // Exit
  disappear: { cat: 'exit', id: 1, subtype: 0, filter: 'fade', dur: 1 },
  fadeout: { cat: 'exit', id: 10, subtype: 0, filter: 'fade', dur: 550 },
  flyout: { cat: 'exit', id: 2, subtype: 4, filter: 'fly', dur: 550 },
  wipeout: { cat: 'exit', id: 22, subtype: 4, filter: 'wipe(left)', dur: 550 },
  wipeoutleft: { cat: 'exit', id: 22, subtype: 4, filter: 'wipe(left)', dur: 550 },
  wipeoutright: { cat: 'exit', id: 22, subtype: 8, filter: 'wipe(right)', dur: 550 },
  zoomout: { cat: 'exit', id: 53, subtype: 0, filter: 'zoom', dur: 500 },
  contract: { cat: 'exit', id: 53, subtype: 0, filter: 'zoom', dur: 550 },
  collapse: { cat: 'exit', id: 6, subtype: 0, kind: 'scale', x: 100000, y: 0, autoRev: false, dur: 550 },
  shrinkout: { cat: 'exit', id: 6, subtype: 0, kind: 'scale', x: 0, y: 0, autoRev: false, dur: 550 },
  sinkdown: { cat: 'exit', id: 42, subtype: 4, filter: 'fade', dur: 650 },
  dissolveout: { cat: 'exit', id: 9, subtype: 0, filter: 'dissolve', dur: 600 },
  circleout: { cat: 'exit', id: 6, subtype: 16, filter: 'circle(out)', dur: 600 },
  diamondout: { cat: 'exit', id: 8, subtype: 16, filter: 'diamond(out)', dur: 600 },
  boxout: { cat: 'exit', id: 4, subtype: 16, filter: 'box(out)', dur: 600 },
  wheelout: { cat: 'exit', id: 21, subtype: 4, filter: 'wheel(4)', dur: 650 },
  splitout: { cat: 'exit', id: 16, subtype: 21, filter: 'split(outVertical)', dur: 600 },
  blindsout: { cat: 'exit', id: 3, subtype: 10, filter: 'blinds(horizontal)', dur: 600 },
  checkerout: { cat: 'exit', id: 5, subtype: 10, filter: 'checkerboard(across)', dur: 600 },
  shrinkturn: { cat: 'exit', id: 6, subtype: 0, kind: 'scale', x: 0, y: 0, autoRev: false, dur: 700 },
  boomerang: { cat: 'exit', id: 2, subtype: 8, filter: 'fly', dur: 700 },
  curvedown: { cat: 'exit', id: 42, subtype: 4, filter: 'fade', dur: 700 },
  spiralout: { cat: 'exit', id: 53, subtype: 0, filter: 'zoom', dur: 750 },
  swish: { cat: 'exit', id: 2, subtype: 2, filter: 'fly', dur: 550 },
  whip: { cat: 'exit', id: 2, subtype: 8, filter: 'fly', dur: 450 },
  // Motion Paths — Full WPS/PowerPoint Lines, Curves, Basic & Special!
  moveright: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.25 0 E', dur: 1200 },
  moveleft: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L -0.25 0 E', dur: 1200 },
  moveup: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0 -0.2 E', dur: 1200 },
  movedown: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0 0.2 E', dur: 1200 },
  movediag: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.22 0.16 E', dur: 1200 },
  diagdownright: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.24 0.2 E', dur: 1200 },
  diagupright: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.24 -0.2 E', dur: 1200 },
  arcdown: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.08 0.16 0.22 0.16 0.3 0 E', dur: 1400 },
  arcup: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.08 -0.18 0.22 -0.18 0.3 0 E', dur: 1400 },
  arcleft: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C -0.14 0.06 -0.14 0.22 0 0.28 E', dur: 1400 },
  arcright: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.14 0.06 0.14 0.22 0 0.28 E', dur: 1400 },
  sinewave: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.04 -0.06 0.08 -0.06 0.12 0 C 0.16 0.06 0.2 0.06 0.24 0 C 0.28 -0.06 0.32 -0.06 0.36 0 E', dur: 2000 },
  wavepath: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 Q 0.06 -0.1 0.12 0 T 0.24 0 T 0.36 0 E', dur: 1800 },
  zigzag: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.06 -0.1 L 0.12 0.1 L 0.18 -0.1 L 0.24 0.1 L 0.3 0 E', dur: 1600 },
  stairsdown: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.08 0 L 0.08 0.07 L 0.16 0.07 L 0.16 0.14 L 0.24 0.14 L 0.24 0.21 E', dur: 1800 },
  turndownright: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0 0.18 L 0.24 0.18 E', dur: 1500 },
  turnupright: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0 -0.18 L 0.24 -0.18 E', dur: 1500 },
  heartbeat: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.06 0 L 0.1 -0.12 L 0.14 0.12 L 0.18 -0.06 L 0.22 0 L 0.3 0 E', dur: 1400 },
  movecircle: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.08 -0.1 0.22 -0.1 0.22 0 C 0.22 0.1 0.08 0.1 0 0 E', dur: 2000 },
  movebounce: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.12 -0.12 L 0.24 0 L 0.34 -0.06 L 0.42 0 E', dur: 1600 },
  bounceleft: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L -0.12 -0.12 L -0.24 0 L -0.34 -0.06 L -0.42 0 E', dur: 1600 },
  bounceright: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.12 -0.12 L 0.24 0 L 0.34 -0.06 L 0.42 0 E', dur: 1600 },
  figure8: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.12 -0.12 0.12 0.12 0 0 C -0.12 -0.12 -0.12 0.12 0 0 E', dur: 2400 },
  horizfigure8: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.12 -0.1 0.18 0.1 0 0 C -0.12 -0.1 -0.18 0.1 0 0 E', dur: 2400 },
  spiralleft: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C -0.05 -0.05 0.05 -0.1 0.1 -0.04 C 0.14 0.04 0.04 0.14 -0.06 0.1 C -0.16 0.04 -0.16 -0.12 -0.02 -0.16 E', dur: 2200 },
  spiralright: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.05 -0.05 -0.05 -0.1 -0.1 -0.04 C -0.14 0.04 -0.04 0.14 0.06 0.1 C 0.16 0.04 0.16 -0.12 0.02 -0.16 E', dur: 2200 },
  spring: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.08 -0.05 0.08 0.05 0 0.08 C 0.08 0.03 0.08 0.13 0 0.16 C 0.08 0.11 0.08 0.21 0 0.24 E', dur: 2000 },
  funnel: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.2 0.05 L 0.04 0.1 L 0.16 0.15 L 0.08 0.2 L 0.12 0.25 E', dur: 2000 },
  scurve1: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.1 -0.14 0.18 0.14 0.28 0 E', dur: 1600 },
  scurve2: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.1 0.14 0.18 -0.14 0.28 0 E', dur: 1600 },
  diamondpath: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.12 -0.12 L 0.24 0 L 0.12 0.12 Z', dur: 2000 },
  squarepath: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.18 0 L 0.18 0.18 L 0 0.18 Z', dur: 2000 },
  trianglepath: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.18 0 L 0.09 -0.16 Z', dur: 1800 },
  heartpath: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.06 -0.12 0.18 -0.06 0.18 0.04 C 0.18 0.12 0.08 0.18 0 0.22 C -0.08 0.18 -0.18 0.12 -0.18 0.04 C -0.18 -0.06 -0.06 -0.12 0 0 Z', dur: 2400 },
  star5path: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.14 0.1 L -0.04 0.02 L 0.14 -0.06 L 0.04 0.14 Z', dur: 2200 },
  swoosh: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 C 0.1 -0.12 0.2 0.08 0.34 -0.08 E', dur: 1500 },
  loopdeloop: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.1 0 C 0.16 -0.12 0.02 -0.12 0.08 0 L 0.26 0 E', dur: 1800 },
  custompath: { cat: 'path', id: 1, subtype: 0, kind: 'path', path: 'M 0 0 L 0.25 0 E', dur: 1500 },
};

function buildTimingEffectPar(spid, spec, nextId) {
  const key = String(spec?.type || spec || 'fade').toLowerCase().replace(/[\s_-]+/g, '');
  const preset = ANIM_PRESETS[key] || ANIM_PRESETS.fade;
  const dur = Number(spec?.dur) > 0 ? Math.round(Number(spec.dur)) : preset.dur;
  const delay = Number(spec?.delay) >= 0 ? Math.round(Number(spec.delay)) : 0;
  const autoRev = spec?.autoRev ?? preset.autoRev ?? false;
  const idP = nextId();
  let inner = '';

  if (preset.kind === 'rot') {
    const by = Number(spec?.by ?? preset.by);
    const idR = nextId();
    inner =
      `<p:animRot by="${by}"><p:cBhvr><p:cTn id="${idR}" dur="${dur}" fill="hold"/>` +
      `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl>` +
      '<p:attrNameLst><p:attrName>r</p:attrName></p:attrNameLst></p:cBhvr></p:animRot>';
  } else if (preset.kind === 'teeter') {
    const id1 = nextId(), id2 = nextId(), id3 = nextId();
    const d3 = Math.max(100, Math.round(dur / 3));
    inner =
      `<p:animRot by="360000"><p:cBhvr><p:cTn id="${id1}" dur="${d3}" fill="hold"/><p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl><p:attrNameLst><p:attrName>r</p:attrName></p:attrNameLst></p:cBhvr></p:animRot>` +
      `<p:animRot by="-720000"><p:cBhvr><p:cTn id="${id2}" dur="${d3}" fill="hold"><p:stCondLst><p:cond delay="${d3}"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl><p:attrNameLst><p:attrName>r</p:attrName></p:attrNameLst></p:cBhvr></p:animRot>` +
      `<p:animRot by="360000"><p:cBhvr><p:cTn id="${id3}" dur="${d3}" fill="hold"><p:stCondLst><p:cond delay="${d3 * 2}"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl><p:attrNameLst><p:attrName>r</p:attrName></p:attrNameLst></p:cBhvr></p:animRot>`;
  } else if (preset.kind === 'scale') {
    const idS = nextId();
    inner =
      `<p:animScale><p:cBhvr><p:cTn id="${idS}" dur="${dur}"${autoRev ? ' autoRev="1"' : ''} fill="hold"/>` +
      `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl></p:cBhvr>` +
      `<p:by x="${spec?.scaleX ?? preset.x}" y="${spec?.scaleY ?? preset.y}"/></p:animScale>`;
  } else if (preset.kind === 'flash') {
    const id1 = nextId(), id2 = nextId(), id3 = nextId();
    const step = Math.max(80, Math.round(dur / 3));
    inner =
      `<p:set><p:cBhvr><p:cTn id="${id1}" dur="${step}" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="hidden"/></p:to></p:set>` +
      `<p:set><p:cBhvr><p:cTn id="${id2}" dur="${step}" fill="hold"><p:stCondLst><p:cond delay="${step}"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set>` +
      `<p:set><p:cBhvr><p:cTn id="${id3}" dur="${step}" fill="hold"><p:stCondLst><p:cond delay="${step * 2}"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set>`;
  } else if (preset.kind === 'opacity') {
    const idO = nextId();
    const val = Math.max(0.05, Math.min(1, Number(spec?.opacity ?? preset.val ?? 0.4)));
    inner =
      `<p:anim calcmode="lin" valueType="num"><p:cBhvr><p:cTn id="${idO}" dur="${dur}" autoRev="1" fill="hold"/>` +
      `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl>` +
      '<p:attrNameLst><p:attrName>style.opacity</p:attrName></p:attrNameLst></p:cBhvr>' +
      `<p:tavLst><p:tav tm="0"><p:val><fltVal val="1"/></p:val></p:tav><p:tav tm="100000"><p:val><fltVal val="${val}"/></p:val></p:tav></p:tavLst></p:anim>`;
  } else if (preset.kind === 'fillColor') {
    const idC = nextId();
    const col = String(spec?.color || preset.color || 'F59E0B').replace(/^#/, '');
    inner =
      `<p:animClr clrSpc="rgb"><p:cBhvr><p:cTn id="${idC}" dur="${dur}" fill="hold"/>` +
      `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl>` +
      '<p:attrNameLst><p:attrName>fillcolor</p:attrName></p:attrNameLst></p:cBhvr>' +
      `<p:to><a:srgbClr val="${col}"/></p:to></p:animClr>`;
  } else if (preset.kind === 'path') {
    const idM = nextId();
    const dPath = spec?.path || preset.path;
    inner =
      `<p:animMotion origin="layout" path="${dPath}" pathEditMode="relative"><p:cBhvr><p:cTn id="${idM}" dur="${dur}" fill="hold"/>` +
      `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl>` +
      '<p:attrNameLst><p:attrName>ppt_x</p:attrName><p:attrName>ppt_y</p:attrName></p:attrNameLst></p:cBhvr></p:animMotion>';
  } else if (preset.cat === 'exit') {
    const idS = nextId();
    const setHide =
      `<p:set><p:cBhvr><p:cTn id="${idS}" dur="1" fill="hold"><p:stCondLst><p:cond delay="${dur}"/></p:stCondLst></p:cTn>` +
      `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr>` +
      '<p:to><p:strVal val="hidden"/></p:to></p:set>';
    if (key === 'disappear') {
      inner = setHide.replace(`delay="${dur}"`, 'delay="0"');
    } else {
      const idA = nextId();
      inner =
        `<p:animEffect transition="out" filter="${preset.filter}"><p:cBhvr><p:cTn id="${idA}" dur="${dur}" fill="hold"/>` +
        `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl></p:cBhvr></p:animEffect>${setHide}`;
    }
  } else {
    const idSet = nextId();
    const setVis =
      `<p:set><p:cBhvr><p:cTn id="${idSet}" dur="1" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn>` +
      `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr>` +
      '<p:to><p:strVal val="visible"/></p:to></p:set>';
    if (key === 'appear') {
      inner = setVis;
    } else {
      const idA = nextId();
      inner =
        `${setVis}<p:animEffect transition="in" filter="${preset.filter}"><p:cBhvr><p:cTn id="${idA}" dur="${dur}" fill="hold"/>` +
        `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl></p:cBhvr></p:animEffect>`;
    }
  }

  const triggerMode = String(spec?.trigger || 'withPrevious').toLowerCase();
  const nodeType = triggerMode === 'onclick' ? 'clickEffect'
    : (triggerMode === 'afterprevious' ? 'afterEffect' : 'withEffect');
  const stCond = (triggerMode === 'afterprevious' && spec?._prevId)
    ? `<p:cond evt="onEnd" delay="${delay}"><p:tn val="${spec._prevId}"/></p:cond>`
    : `<p:cond delay="${delay}"/>`;
  // Studio easing (accel / decel / bounceEnd) + repeatCount continuous loops!
  const accelAttr = spec?.accel !== undefined ? ` accel="${Math.round(Math.max(0, Math.min(1, Number(spec.accel))) * 100000)}"` : '';
  const decelAttr = spec?.decel !== undefined ? ` decel="${Math.round(Math.max(0, Math.min(1, Number(spec.decel))) * 100000)}"` : '';
  const repVal = spec?.repeat === true || spec?.repeat === 'indefinite'
    ? 'indefinite'
    : (Number(spec?.repeat) > 1 ? String(Math.round(Number(spec.repeat) * 1000)) : '');
  const repAttr = repVal ? ` repeatCount="${repVal}"` : '';

  return {
    id: idP,
    xml:
      `<p:par><p:cTn id="${idP}" presetID="${preset.id}" presetClass="${preset.cat}" presetSubtype="${preset.subtype}" fill="hold" grpId="0" nodeType="${nodeType}"${accelAttr}${decelAttr}${repAttr}>` +
      `<p:stCondLst>${stCond}</p:stCondLst><p:childTnLst>${inner}</p:childTnLst></p:cTn></p:par>`,
  };
}

function buildInteractiveSeqXml(triggerSpec, nextId, bldSpids) {
  const triggerSpid = Number(triggerSpec?.onClickSpid ?? triggerSpec?.triggerSpid);
  const effects = Array.isArray(triggerSpec?.effects) ? triggerSpec.effects : [];
  if (!triggerSpid || !effects.length) return '';

  const idSeq = nextId();
  const idOuter = nextId();
  const idGroup = nextId();
  const pars = [];
  let prevId = null;

  for (const eff of effects) {
    const spid = Number(eff?.spid);
    if (!spid) continue;
    bldSpids.push(spid);
    const built = buildTimingEffectPar(spid, { ...eff, _prevId: prevId }, nextId);
    pars.push(built.xml);
    prevId = built.id;
  }
  if (!pars.length) return '';

  return (
    `<p:seq concurrent="1" nextAc="seek">` +
    `<p:cTn id="${idSeq}" restart="whenNotActive" fill="hold" evtFilter="cancelBubble" nodeType="interactiveSeq">` +
    `<p:stCondLst><p:cond evt="onClick" delay="0"><p:tgtEl><p:spTgt spid="${triggerSpid}"/></p:tgtEl></p:cond></p:stCondLst>` +
    '<p:endSync evt="end" delay="0"><p:rtn val="all"/></p:endSync>' +
    '<p:childTnLst>' +
    `<p:par><p:cTn id="${idOuter}" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>` +
    `<p:par><p:cTn id="${idGroup}" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>` +
    pars.join('') +
    '</p:childTnLst></p:cTn></p:par>' +
    '</p:childTnLst></p:cTn></p:par>' +
    '</p:childTnLst></p:cTn>' +
    `<p:nextCondLst><p:cond evt="onClick" delay="0"><p:tgtEl><p:spTgt spid="${triggerSpid}"/></p:tgtEl></p:cond></p:nextCondLst>` +
    '</p:seq>'
  );
}

function buildEntranceTimingXml(shapeIds = [], animation = 'fade', triggers = []) {
  const isSpecList = Array.isArray(animation);
  const triggerList = Array.isArray(triggers) ? triggers : [];
  const mode = String(animation || 'none').toLowerCase();
  if (!isSpecList && !triggerList.length && (mode === 'none' || !shapeIds.length)) return '';

  let cid = 5;
  const nextId = () => cid++;
  const bldSpids = [];
  const mainSteps = []; // array of click-step <p:par> groups

  const specs = isSpecList
    ? animation
    : (mode !== 'none' ? shapeIds.map((spid, idx) => ({ spid, type: mode, delay: idx === 0 ? 0 : idx * 250 })) : []);

  let curGroup = [];
  let prevId = null;
  const flushGroup = (isAutoFirst) => {
    if (!curGroup.length) return;
    const idOuter = nextId();
    const idGrp = nextId();
    const stOuter = isAutoFirst
      ? '<p:cond delay="indefinite"/><p:cond evt="onBegin" delay="0"><p:tn val="2"/></p:cond>'
      : '<p:cond delay="indefinite"/>';
    mainSteps.push(
      `<p:par><p:cTn id="${idOuter}" fill="hold"><p:stCondLst>${stOuter}</p:stCondLst><p:childTnLst>` +
      `<p:par><p:cTn id="${idGrp}" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>` +
      curGroup.join('') +
      '</p:childTnLst></p:cTn></p:par>' +
      '</p:childTnLst></p:cTn></p:par>'
    );
    curGroup = [];
  };

  specs.forEach((spec, idx) => {
    const spid = Number(spec?.spid);
    if (!spid) return;
    const trig = String(spec?.trigger || 'withPrevious').toLowerCase();
    if (trig === 'onclick' && curGroup.length > 0) {
      flushGroup(mainSteps.length === 0 && idx > 0);
      prevId = null;
    }
    bldSpids.push(spid);
    const built = buildTimingEffectPar(spid, { ...spec, _prevId: prevId }, nextId);
    curGroup.push(built.xml);
    prevId = built.id;
  });
  flushGroup(mainSteps.length === 0 && specs.length > 0 && String(specs[0]?.trigger || '').toLowerCase() !== 'onclick');

  // Interactive click-triggered sequences (conditional animations!)
  const interactiveSeqs = triggerList
    .map((tr) => buildInteractiveSeqXml(tr, nextId, bldSpids))
    .filter(Boolean)
    .join('');

  if (!mainSteps.length && !interactiveSeqs) return '';
  const bldLst = bldSpids.length
    ? `<p:bldLst>${[...new Set(bldSpids)].map((spid) => `<p:bldP spid="${spid}" grpId="0"/>`).join('')}</p:bldLst>`
    : '';

  const mainSeqXml = mainSteps.length
    ? '<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>' +
    mainSteps.join('') +
    '</p:childTnLst></p:cTn>' +
    '<p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst>' +
    '<p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst>' +
    '</p:seq>'
    : '';

  return (
    '<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>' +
    mainSeqXml +
    interactiveSeqs +
    `</p:childTnLst></p:cTn></p:par></p:tnLst>${bldLst}</p:timing>`
  );
}

function readPptx(filePath) {
  return withTempDir((dir) => {
    extractZip(filePath, dir);
    const slidesDir = path.join(dir, 'ppt/slides');
    if (!fs.existsSync(slidesDir)) throw new Error('Invalid .pptx file (missing ppt/slides).');
    const files = fs.readdirSync(slidesDir)
      .filter((f) => /^slide\d+\.xml$/i.test(f))
      .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));

    const slides = files.map((f, idx) => {
      const xml = fs.readFileSync(path.join(slidesDir, f), 'utf8');
      const texts = [];
      const tRe = /<(?:a|m):t(?:\s[^>]*)?>([\s\S]*?)<\/(?:a|m):t>/gi;
      let tm;
      while ((tm = tRe.exec(xml))) {
        const val = xmlUnesc(tm[1]).trim();
        if (val) texts.push(val);
      }
      const imageCount = (xml.match(/<p:pic\b/gi) || []).length;
      const transMatch = xml.match(/<p:transition\b[^>]*>\s*<p:(\w+)\b/i);
      return {
        index: idx + 1,
        file: f,
        title: texts[0] || '',
        texts,
        imageCount,
        transition: transMatch ? transMatch[1] : 'none',
        hasAnimation: /<p:timing\b/i.test(xml),
      };
    });
    return { path: filePath, slideCount: slides.length, slides };
  });
}

function rPrWithFont(font, sz, extraAttrs = '', colorHex = '') {
  const f = xmlEsc(font);
  const clr = colorHex ? `<a:solidFill><a:srgbClr val="${colorHex}"/></a:solidFill>` : '';
  return `<a:rPr lang="vi-VN" sz="${sz}"${extraAttrs}>${clr}<a:latin typeface="${f}"/><a:cs typeface="${f}"/></a:rPr>`;
}

function buildPptxParagraphRuns(rawLine, font, sz, extraAttrs = '', colorHex = '') {
  const segs = splitMathSegments(rawLine);
  if (!segs.length) return `<a:r>${rPrWithFont(font, sz, extraAttrs, colorHex)}<a:t></a:t></a:r>`;
  return segs.map((seg) => {
    if (seg.kind === 'math' || seg.kind === 'display_math') {
      const uni = renderUnicodeMathInText(`$${seg.value}$`);
      return (
        `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">` +
        `<mc:Choice Requires="a14"><a14:m>${latexToOmml(seg.value)}</a14:m></mc:Choice>` +
        `<mc:Fallback><a:r>${rPrWithFont(font, sz, extraAttrs, colorHex)}<a:t>${xmlEsc(uni)}</a:t></a:r></mc:Fallback>` +
        `</mc:AlternateContent>`
      );
    }
    return `<a:r>${rPrWithFont(font, sz, extraAttrs, colorHex)}<a:t>${xmlEsc(seg.value)}</a:t></a:r>`;
  }).join('');
}

function pPrXml({ algn = '', lnPct = 0, spcBef = 0, spcAft = 0 } = {}) {
  const attrs = algn ? ` algn="${algn}"` : '';
  const children = [];
  if (lnPct > 0) children.push(`<a:lnSpc><a:spcPct val="${lnPct}"/></a:lnSpc>`);
  if (spcBef > 0) children.push(`<a:spcBef><a:spcPts val="${spcBef}"/></a:spcBef>`);
  if (spcAft > 0) children.push(`<a:spcAft><a:spcPts val="${spcAft}"/></a:spcAft>`);
  return children.length ? `<a:pPr${attrs}>${children.join('')}</a:pPr>` : (attrs ? `<a:pPr${attrs}/>` : '');
}

function rectShape(id, name, x, y, cx, cy, fillHex) {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`
  );
}

async function resolveImageBytes(imgSpec) {
  const spec = String(imgSpec || '').trim();
  if (!spec) return null;
  if (/^https?:\/\//i.test(spec)) {
    const res = await fetch(spec, { headers: { 'User-Agent': 'REV2-Office/2.0' } });
    if (!res.ok) throw new Error(`Failed to download image (${res.status}): ${spec}`);
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    const ext = ct.includes('png') ? 'png' : (ct.includes('webp') ? 'webp' : (ct.includes('gif') ? 'gif' : 'jpg'));
    const mime = ext === 'svg' ? 'image/svg+xml' : (ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : (ext === 'gif' ? 'image/gif' : 'image/jpeg')));
    return { buf: Buffer.from(await res.arrayBuffer()), ext, mime };
  }
  const abs = path.resolve(spec);
  if (!fs.existsSync(abs)) throw new Error(`Image file not found: ${abs}`);
  const rawExt = path.extname(abs).toLowerCase().replace('.', '') || 'png';
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
  const mime = ext === 'svg' ? 'image/svg+xml' : (ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : (ext === 'gif' ? 'image/gif' : 'image/jpeg')));
  return { buf: fs.readFileSync(abs), ext, mime };
}

function renderCanvasShape(s, fallbackId, font) {
  const id = Number(s?.id) || fallbackId;
  const name = xmlEsc(String(s?.name || `Shape_${id}`));
  const pxToEmu = (v) => Math.round(Number(v || 0) * 9525);
  const x = s?.emu ? Math.round(s.x || 0) : pxToEmu(s?.x ?? 0);
  const y = s?.emu ? Math.round(s.y || 0) : pxToEmu(s?.y ?? 0);
  const w = s?.emu ? Math.round(s.w || 952500) : pxToEmu(s?.w ?? 100);
  const h = s?.emu ? Math.round(s.h || 952500) : pxToEmu(s?.h ?? 100);
  const rotAttr = s?.rot ? ` rot="${Math.round(Number(s.rot) * 60000)}"` : '';
  const flipAttr = `${s?.flipH ? ' flipH="1"' : ''}${s?.flipV ? ' flipV="1"' : ''}`;
  const prst = String(s?.type || 'rect');
  const geom = prst === 'roundRect'
    ? `<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val ${Math.round(s?.radius ?? 12000)}"/></a:avLst></a:prstGeom>`
    : `<a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom>`;

  const opacity = s?.opacity !== undefined ? Math.max(0, Math.min(1, Number(s.opacity))) : 1;
  const alphaXml = opacity < 1 ? `<a:alpha val="${Math.round(opacity * 100000)}"/>` : '';

  // Fill: multi-stop linear/radial gradient OR solid hex OR none
  let fillXml = '';
  if (s?.grad && Array.isArray(s.grad.colors) && s.grad.colors.length >= 2) {
    const cols = s.grad.colors;
    const gs = cols.map((c, ci) => {
      const hex = String(typeof c === 'string' ? c : c.color).replace(/^#/, '');
      const pos = typeof c === 'object' && c.pos !== undefined
        ? Math.round(c.pos * 100000)
        : Math.round((ci / (cols.length - 1)) * 100000);
      const ca = (typeof c === 'object' && c.opacity !== undefined)
        ? `<a:alpha val="${Math.round(c.opacity * 100000)}"/>`
        : alphaXml;
      return `<a:gs pos="${pos}"><a:srgbClr val="${hex}">${ca}</a:srgbClr></a:gs>`;
    }).join('');
    const dir = s.grad.type === 'radial'
      ? '<a:path path="circle"><a:fillToRect l="50000" t="50000" r="50000" b="50000"/></a:path>'
      : `<a:lin ang="${Math.round(((s.grad.angle ?? 90) % 360) * 60000)}" scaled="1"/>`;
    fillXml = `<a:gradFill flip="none" rotWithShape="1"><a:gsLst>${gs}</a:gsLst>${dir}</a:gradFill>`;
  } else {
    const fillHex = String(s?.fill ?? '0284C7').replace(/^#/, '');
    fillXml = fillHex.toLowerCase() === 'none'
      ? '<a:noFill/>'
      : `<a:solidFill><a:srgbClr val="${fillHex}">${alphaXml}</a:srgbClr></a:solidFill>`;
  }

  const borderHex = s?.border ? String(s.border).replace(/^#/, '') : '';
  const borderW = Math.round((Number(s?.borderW) || 1.5) * 12700);
  const lnXml = borderHex
    ? `<a:ln w="${borderW}"><a:solidFill><a:srgbClr val="${borderHex}"/></a:solidFill></a:ln>`
    : '<a:ln><a:noFill/></a:ln>';

  // Effects: outer drop shadow + radiant glow
  let effInner = '';
  if (s?.shadow) {
    const sh = typeof s.shadow === 'object' ? s.shadow : {};
    const blur = Math.round((sh.blur ?? 10) * 12700);
    const dist = Math.round((sh.dist ?? 5) * 12700);
    const dir = Math.round((sh.dir ?? 45) * 60000);
    const col = String(sh.color || '000000').replace(/^#/, '');
    const al = Math.round((sh.alpha ?? 0.45) * 100000);
    effInner += `<a:outerShdw blurRad="${blur}" dist="${dist}" dir="${dir}" algn="ctr" rotWithShape="0"><a:srgbClr val="${col}"><a:alpha val="${al}"/></a:srgbClr></a:outerShdw>`;
  }
  if (s?.glow) {
    const gl = typeof s.glow === 'object' ? s.glow : {};
    const rad = Math.round((gl.radius ?? 14) * 12700);
    const col = String(gl.color || 'FDE047').replace(/^#/, '');
    const al = Math.round((gl.alpha ?? 0.6) * 100000);
    effInner += `<a:glow rad="${rad}"><a:srgbClr val="${col}"><a:alpha val="${al}"/></a:srgbClr></a:glow>`;
  }
  const effXml = effInner ? `<a:effectLst>${effInner}</a:effectLst>` : '';

  // TRUE OOXML 3D scene + extrusion bevel + material lighting!
  let d3Xml = '';
  if (s?.d3) {
    const d = typeof s.d3 === 'object' ? s.d3 : {};
    const depth = Math.round((d.depth ?? 10) * 12700);
    const btW = Math.round((d.bevelW ?? 4) * 12700);
    const btH = Math.round((d.bevelH ?? 3) * 12700);
    const mat = d.material || 'warmMatte';
    const cam = d.camera || 'orthographicFront';
    const rig = d.rig || 'threePt';
    const hasRot = d.rotX || d.rotY || d.rotZ;
    const rotXml = hasRot
      ? `<a:rot lat="${Math.round((d.rotX || 0) * 60000)}" lon="${Math.round((d.rotY || 0) * 60000)}" rev="${Math.round((d.rotZ || 0) * 60000)}"/>`
      : '';
    const extCol = d.extColor ? `<a:extrusionClr><a:srgbClr val="${String(d.extColor).replace(/^#/, '')}"/></a:extrusionClr>` : '';
    const contCol = d.contourColor ? `<a:contourClr><a:srgbClr val="${String(d.contourColor).replace(/^#/, '')}"/></a:contourClr>` : '';
    const contW = d.contourW ? ` contourW="${Math.round(d.contourW * 12700)}"` : '';
    d3Xml =
      `<a:scene3d><a:camera prst="${cam}">${rotXml}</a:camera><a:lightRig rig="${rig}" dir="t"/></a:scene3d>` +
      `<a:sp3d extrusionH="${depth}"${contW} prstMaterial="${mat}">` +
      `<a:bevelT w="${btW}" h="${btH}" prst="${d.bevelT || 'circle'}"/>` +
      (d.bevelB ? `<a:bevelB w="${btW}" h="${btH}" prst="${d.bevelB}"/>` : '') +
      `${extCol}${contCol}</a:sp3d>`;
  }

  const txt = String(s?.text || '');
  const sz = Math.round((Number(s?.fontSize) || 18) * 100);
  const color = String(s?.color || 'FFFFFF').replace(/^#/, '');
  const algn = s?.align || 'ctr';
  const bold = s?.bold ? ' b="1"' : '';
  const bodyXml = txt
    ? `<p:txBody><a:bodyPr wrap="square" anchor="ctr" lIns="76200" rIns="76200" tIns="38100" bIns="38100"/><a:lstStyle/>` +
    txt.split(/\r?\n/).map((ln) => `<a:p>${pPrXml({ algn })}${buildPptxParagraphRuns(ln, font, sz, bold, color)}</a:p>`).join('') +
    '</p:txBody>'
    : '<p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody>';
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm${rotAttr}${flipAttr}><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>` +
    `${geom}${fillXml}${lnXml}${effXml}${d3Xml}</p:spPr>${bodyXml}</p:sp>`
  );
}

function renderCanvasImagePic(s, fallbackId, relId) {
  const id = Number(s?.id) || fallbackId;
  const name = xmlEsc(String(s?.name || `Image_${id}`));
  const pxToEmu = (v) => Math.round(Number(v || 0) * 9525);
  const x = s?.emu ? Math.round(s.x || 0) : pxToEmu(s?.x ?? 0);
  const y = s?.emu ? Math.round(s.y || 0) : pxToEmu(s?.y ?? 0);
  const w = s?.emu ? Math.round(s.w || 12192000) : pxToEmu(s?.w ?? 1280);
  const h = s?.emu ? Math.round(s.h || 6858000) : pxToEmu(s?.h ?? 720);
  const rotAttr = s?.rot ? ` rot="${Math.round(Number(s.rot) * 60000)}"` : '';
  const flipAttr = `${s?.flipH ? ' flipH="1"' : ''}${s?.flipV ? ' flipV="1"' : ''}`;
  const prst = s?.radius ? `<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val ${Math.round(s.radius)}"/></a:avLst></a:prstGeom>` : '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>';
  const opacity = s?.opacity !== undefined ? Math.max(0, Math.min(1, Number(s.opacity))) : 1;
  const alphaMod = opacity < 1 ? `<a:alphaModFix amt="${Math.round(opacity * 100000)}"/>` : '';
  let effInner = '';
  if (s?.shadow) {
    const sh = typeof s.shadow === 'object' ? s.shadow : {};
    effInner += `<a:outerShdw blurRad="${Math.round((sh.blur ?? 10) * 12700)}" dist="${Math.round((sh.dist ?? 5) * 12700)}" dir="${Math.round((sh.dir ?? 45) * 60000)}" algn="ctr" rotWithShape="0"><a:srgbClr val="${String(sh.color || '000000').replace(/^#/, '')}"><a:alpha val="${Math.round((sh.alpha ?? 0.45) * 100000)}"/></a:srgbClr></a:outerShdw>`;
  }
  if (s?.glow) {
    const gl = typeof s.glow === 'object' ? s.glow : {};
    effInner += `<a:glow rad="${Math.round((gl.radius ?? 14) * 12700)}"><a:srgbClr val="${String(gl.color || 'FDE047').replace(/^#/, '')}"><a:alpha val="${Math.round((gl.alpha ?? 0.6) * 100000)}"/></a:srgbClr></a:glow>`;
  }
  const effXml = effInner ? `<a:effectLst>${effInner}</a:effectLst>` : '';
  return (
    `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${name}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="${relId}">${alphaMod}</a:blip><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr><a:xfrm${rotAttr}${flipAttr}><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>${prst}${effXml}</p:spPr></p:pic>`
  );
}

function buildAudioShapeXml(spid, audioRelId, { hideIcon = true, name = 'AudioTrack' } = {}) {
  // Valid ECMA-376 embedded audio node (auto-plays seamlessly when paired with <p:audio> in timing!)
  const off = hideIcon ? 'x="-1200000" y="-1200000"' : 'x="11400000" y="6100000"';
  return (
    `<p:pic><p:nvPicPr><p:cNvPr id="${spid}" name="${xmlEsc(name)}"><a:hlinkClick r:id="" action="ppaction://media"/></p:cNvPr>` +
    `<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr>` +
    `<p:nvPr><a:audioFile r:link="${audioRelId}"/></p:nvPr></p:nvPicPr>` +
    `<p:blipFill><a:blip/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr><a:xfrm><a:off ${off}/><a:ext cx="457200" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
  );
}

function injectAudioTimingNodes(timingXml, audioEntries = []) {
  if (!audioEntries.length) return timingXml;
  const mediaNodes = audioEntries.map((a, idx) => {
    const idNode = 9000 + idx * 4;
    const idCond = idNode + 1;
    const vol = Math.round(Math.max(0, Math.min(1, Number(a.volume ?? 0.9))) * 100000);
    const delay = Math.round(Number(a.delay ?? 0));
    const rep = a.loop ? ' repeatCount="indefinite"' : '';
    return (
      `<p:audio><p:cMediaNode vol="${vol}" showWhenStopped="0">` +
      `<p:cTn id="${idNode}" fill="hold"${rep} display="0">` +
      `<p:stCondLst><p:cond delay="${delay}"/></p:stCondLst>` +
      `<p:endCondLst><p:cond evt="onStopAudio" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:endCondLst>` +
      '</p:cTn>' +
      `<p:tgtEl><p:spTgt spid="${a.spid}"/></p:tgtEl>` +
      '</p:cMediaNode></p:audio>'
    );
  }).join('');

  if (timingXml && timingXml.includes('</p:childTnLst></p:cTn></p:par></p:tnLst>')) {
    return timingXml.replace(
      '</p:childTnLst></p:cTn></p:par></p:tnLst>',
      `${mediaNodes}</p:childTnLst></p:cTn></p:par></p:tnLst>`
    );
  }
  return (
    '<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>' +
    mediaNodes +
    '</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>'
  );
}

function injectTransitionSound(transitionXml, audioRelId, name = 'sound.wav', loop = false) {
  if (!audioRelId) return transitionXml;
  const loopAttr = loop ? ' loop="1"' : '';
  const sndXml = `<p:sndAc><p:stSnd><p:snd r:embed="${audioRelId}" name="${xmlEsc(name)}"${loopAttr}/></p:stSnd></p:sndAc>`;
  if (transitionXml && transitionXml.includes('</p:transition>')) {
    return transitionXml.replace('</p:transition>', `${sndXml}</p:transition>`);
  }
  return `<p:transition spd="fast">${sndXml}</p:transition>`;
}

function buildSlideXml(slide, idx, total, { themeName = 'ocean', font = DEFAULT_FONT, imgRelId = null, shapeImgRels = {}, audioEntries = [] } = {}) {
  const th = PPTX_THEMES[themeName] || PPTX_THEMES.ocean;
  const hasShapes = Array.isArray(slide?.shapes) && slide.shapes.length > 0;
  const isTitleSlide = !hasShapes && (slide?.layout === 'title' || (idx === 0 && !slide?.bullets?.length && !slide?.equation && !imgRelId));
  const title = String(slide?.title || '');
  const subtitle = String(slide?.subtitle || slide?.body || '');
  let transition = getTransitionXml(slide?.transition || 'fade', slide?.autoAdvanceMs || 0);
  // First audio track plays via universal ECMA-376 <p:transition><p:sndAc> (works in BOTH PowerPoint AND WPS!)
  if (audioEntries.length > 0) {
    transition = injectTransitionSound(transition, audioEntries[0].relId, audioEntries[0].name, audioEntries[0].loop);
  }
  const animMode = Array.isArray(slide?.animations) && slide.animations.length
    ? slide.animations
    : (slide?.animation ?? (hasShapes ? 'none' : 'fade'));
  const animatedIds = [];
  let shapes = '';

  if (hasShapes) {
    slide.shapes.forEach((s, si) => {
      const sid = Number(s?.id) || (10 + si);
      if (String(s?.type || '').toLowerCase() === 'image' && shapeImgRels[sid]) {
        shapes += renderCanvasImagePic(s, sid, shapeImgRels[sid]);
      } else {
        shapes += renderCanvasShape(s, sid, font);
      }
      animatedIds.push(sid);
    });
  } else if (isTitleSlide) {
    shapes += rectShape(2, 'AccentBar', 914400, 4114800, 2743200, 91440, th.bar);
    shapes +=
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="914400" y="1828800"/><a:ext cx="10363200" cy="2100000"/></a:xfrm>' +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
      '<p:txBody><a:bodyPr anchor="b"/><a:lstStyle/>' +
      `<a:p>${pPrXml({ algn: 'l', spcAft: 1000 })}${buildPptxParagraphRuns(title, font, 4000, ' b="1"', th.titleText)}</a:p>` +
      '</p:txBody></p:sp>';
    animatedIds.push(3);
    if (subtitle) {
      shapes +=
        '<p:sp><p:nvSpPr><p:cNvPr id="4" name="Subtitle"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="914400" y="4389120"/><a:ext cx="10363200" cy="1100000"/></a:xfrm>' +
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
        '<p:txBody><a:bodyPr/><a:lstStyle/>' +
        `<a:p>${pPrXml({ algn: 'l' })}${buildPptxParagraphRuns(subtitle, font, 2000, '', 'E2E8F0')}</a:p>` +
        '</p:txBody></p:sp>';
      animatedIds.push(4);
    }
  } else {
    // Top color bar + left accent stripe next to title
    shapes += rectShape(2, 'TopBar', 0, 0, 12192000, 91440, th.primary);
    shapes += rectShape(3, 'TitleStripe', 609600, 381000, 91440, 822960, th.accent);

    // Title
    shapes +=
      '<p:sp><p:nvSpPr><p:cNvPr id="4" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="822960" y="342900"/><a:ext cx="10744200" cy="914400"/></a:xfrm>' +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
      '<p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/>' +
      `<a:p>${buildPptxParagraphRuns(title, font, 3000, ' b="1"', th.primary)}</a:p>` +
      '</p:txBody></p:sp>';
    animatedIds.push(4);

    // Automatic 2-column layout when an image is attached!
    const contentCx = imgRelId ? 6350000 : 10744200;
    const paras = [];
    if (slide?.body) {
      for (const ln of String(slide.body).split(/\r?\n/).filter(Boolean)) {
        paras.push(`<a:p>${pPrXml({ lnPct: 125000, spcAft: 800 })}${buildPptxParagraphRuns(ln, font, 2000, '', th.text)}</a:p>`);
      }
    }
    if (Array.isArray(slide?.bullets)) {
      for (const b of slide.bullets) {
        paras.push(`<a:p>${pPrXml({ lnPct: 125000, spcAft: 1000 })}${buildPptxParagraphRuns(`•  ${String(b)}`, font, 2000, '', th.text)}</a:p>`);
      }
    }
    if (slide?.equation) {
      const eq = String(slide.equation).replace(/^\$\$|\$\$$/g, '');
      paras.push(`<a:p>${pPrXml({ algn: 'ctr', spcBef: 1400, spcAft: 600 })}${buildPptxParagraphRuns(`$$${eq}$$`, font, 2400, '', th.primary)}</a:p>`);
    }
    if (!paras.length) paras.push('<a:p/>');

    shapes +=
      '<p:sp><p:nvSpPr><p:cNvPr id="5" name="Content"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
      `<p:spPr><a:xfrm><a:off x="685800" y="1560000"/><a:ext cx="${contentCx}" cy="4650000"/></a:xfrm>` +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
      `<p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${paras.join('')}</p:txBody></p:sp>`;
    animatedIds.push(5);

    if (imgRelId) {
      shapes +=
        '<p:pic><p:nvPicPr><p:cNvPr id="6" name="Picture"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>' +
        `<p:blipFill><a:blip r:embed="${imgRelId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
        '<p:spPr><a:xfrm><a:off x="7350000" y="1620000"/><a:ext cx="4200000" cy="4000000"/></a:xfrm>' +
        '<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 3500"/></a:avLst></a:prstGeom></p:spPr></p:pic>';
      animatedIds.push(6);
    }

    // Subtle footer slide number
    shapes +=
      '<p:sp><p:nvSpPr><p:cNvPr id="7" name="Footer"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="10200000" y="6380000"/><a:ext cx="1400000" cy="360000"/></a:xfrm>' +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:lstStyle/>' +
      `<a:p>${pPrXml({ algn: 'r' })}${buildPptxParagraphRuns(`${idx + 1} / ${total}`, font, 1200, '', th.muted)}</a:p>` +
      '</p:txBody></p:sp>';
  }

  // Additional audio tracks beyond the transition sound use <p:pic> + <p:audio> timing node
  const extraAudioEntries = audioEntries.slice(1);
  extraAudioEntries.forEach((a) => {
    shapes += buildAudioShapeXml(a.spid, a.relId, { hideIcon: a.hideIcon !== false, name: a.name || 'Audio' });
  });

  const bgColor = slide?.bg
    ? String(slide.bg).replace(/^#/, '')
    : (isTitleSlide ? th.primary : th.bg);
  const baseTiming = buildEntranceTimingXml(animatedIds, animMode, slide?.triggers || []);
  const timing = injectAudioTimingNodes(baseTiming, extraAudioEntries);

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" ' +
    'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
    `<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgColor}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` +
    '<p:spTree>' +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    shapes +
    '</p:spTree></p:cSld>' +
    transition +
    timing +
    '</p:sld>'
  );
}

async function writePptx(filePath, slides = [], { theme = 'ocean', font = DEFAULT_FONT, append = false } = {}) {
  const list = Array.isArray(slides) && slides.length ? slides : [{ title: 'Slide 1', bullets: [] }];
  let imagesAdded = 0;

  return await withTempDirAsync(async (dir) => {
    const files = {};
    const imgDefaults = new Map();
    let startIdx = 0;
    let existingPresXml = '';
    let existingPresRels = '';
    let existingCT = '';

    if (append && fs.existsSync(filePath)) {
      extractZip(filePath, dir);
      const slidesDir = path.join(dir, 'ppt/slides');
      if (fs.existsSync(slidesDir)) {
        const cur = fs.readdirSync(slidesDir).filter((f) => /^slide\d+\.xml$/i.test(f));
        startIdx = cur.reduce((mx, f) => Math.max(mx, Number(f.match(/\d+/)[0])), 0);
      }
      existingPresXml = fs.readFileSync(path.join(dir, 'ppt/presentation.xml'), 'utf8');
      existingPresRels = fs.readFileSync(path.join(dir, 'ppt/_rels/presentation.xml.rels'), 'utf8');
      existingCT = fs.readFileSync(path.join(dir, '[Content_Types].xml'), 'utf8');
    }

    const total = startIdx + list.length;
    const newSlideOverrides = [];
    const newPresRels = [];
    const newSldIds = [];

    for (let i = 0; i < list.length; i += 1) {
      const s = list[i];
      const num = startIdx + i + 1;
      let imgRelId = null;
      let relCounter = 2;
      const slideRels = [];
      const shapeImgRels = {};
      const audioEntries = [];

      const imgInput = s?.image || s?.imageUrl;
      if (imgInput) {
        try {
          const img = await resolveImageBytes(imgInput);
          if (img) {
            const mediaName = `image_${num}.${img.ext}`;
            files[`ppt/media/${mediaName}`] = img.buf;
            imgDefaults.set(img.ext, img.mime);
            imgRelId = `rId${relCounter++}`;
            slideRels.push(`<Relationship Id="${imgRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${mediaName}"/>`);
            imagesAdded += 1;
          }
        } catch (err) {
          console.warn('[office-tools] pptx image skipped:', err?.message || err);
        }
      }

      // Embedded images inside shapes[] (full-bleed Pixar/3D frames, character PNGs, props!)
      if (Array.isArray(s?.shapes)) {
        for (let si = 0; si < s.shapes.length; si += 1) {
          const sh = s.shapes[si];
          const src = sh?.src || sh?.image || sh?.imageUrl;
          if (String(sh?.type || '').toLowerCase() !== 'image' || !src) continue;
          try {
            const img = await resolveImageBytes(src);
            if (img) {
              const sid = Number(sh?.id) || (10 + si);
              const mediaName = `shape_${num}_${sid}.${img.ext}`;
              files[`ppt/media/${mediaName}`] = img.buf;
              imgDefaults.set(img.ext, img.mime);
              const rId = `rId${relCounter++}`;
              shapeImgRels[sid] = rId;
              slideRels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${mediaName}"/>`);
              imagesAdded += 1;
            }
          } catch (err) {
            console.warn('[office-tools] pptx shape image skipped:', err?.message || err);
          }
        }
      }

      // Embedded audio SFX / BGM tracks (ppt/media/audio_*.wav|mp3)
      const audioList = Array.isArray(s?.audio) ? s.audio : (s?.audio ? [s.audio] : []);
      for (let ai = 0; ai < audioList.length; ai += 1) {
        const aItem = typeof audioList[ai] === 'string' ? { src: audioList[ai] } : audioList[ai];
        if (!aItem?.src) continue;
        try {
          const absAudio = path.resolve(String(aItem.src));
          if (!fs.existsSync(absAudio)) continue;
          const ext = path.extname(absAudio).slice(1).toLowerCase() || 'wav';
          const mime = ext === 'mp3' ? 'audio/mpeg' : (ext === 'm4a' ? 'audio/mp4' : 'audio/wav');
          const mediaName = `audio_${num}_${ai + 1}.${ext}`;
          files[`ppt/media/${mediaName}`] = fs.readFileSync(absAudio);
          imgDefaults.set(ext, mime);
          const rId = `rId${relCounter++}`;
          slideRels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/audio" Target="../media/${mediaName}"/>`);
          audioEntries.push({
            spid: 500 + ai,
            relId: rId,
            name: path.basename(absAudio),
            volume: aItem.volume ?? 0.9,
            delay: aItem.delay ?? 0,
            loop: Boolean(aItem.loop),
            hideIcon: aItem.hideIcon !== false,
          });
        } catch (err) {
          console.warn('[office-tools] pptx audio skipped:', err?.message || err);
        }
      }

      const slideRelExtra = slideRels.join('');
      files[`ppt/slides/slide${num}.xml`] = buildSlideXml(s, startIdx + i, total, { themeName: theme, font, imgRelId, shapeImgRels, audioEntries });
      files[`ppt/slides/_rels/slide${num}.xml.rels`] =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
        slideRelExtra +
        '</Relationships>';
      newSlideOverrides.push(
        `<Override PartName="/ppt/slides/slide${num}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
      );
      newPresRels.push(
        `<Relationship Id="rIdSlide${num}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${num}.xml"/>`
      );
      newSldIds.push(`<p:sldId id="${255 + num}" r:id="rIdSlide${num}"/>`);
    }

    const imgExtXml = [...imgDefaults.entries()]
      .map(([ext, mime]) => `<Default Extension="${ext}" ContentType="${mime}"/>`)
      .join('');

    if (append && existingPresXml) {
      let ct = existingCT;
      for (const [ext, mime] of imgDefaults.entries()) {
        if (!new RegExp(`Extension="${ext}"`, 'i').test(ct)) {
          ct = ct.replace('</Types>', `<Default Extension="${ext}" ContentType="${mime}"/></Types>`);
        }
      }
      ct = ct.replace('</Types>', `${newSlideOverrides.join('')}</Types>`);
      files['[Content_Types].xml'] = ct;
      files['ppt/presentation.xml'] = existingPresXml.replace('</p:sldIdLst>', `${newSldIds.join('')}</p:sldIdLst>`);
      files['ppt/_rels/presentation.xml.rels'] = existingPresRels.replace('</Relationships>', `${newPresRels.join('')}</Relationships>`);
    } else {
      files['[Content_Types].xml'] =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        imgExtXml +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
        '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
        '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
        newSlideOverrides.join('') +
        '</Types>';
      files['_rels/.rels'] =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        '</Relationships>';
      files['ppt/presentation.xml'] =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
        'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
        `<p:sldIdLst>${newSldIds.join('')}</p:sldIdLst>` +
        '<p:sldSz cx="12192000" cy="6858000" type="screen16x9"/>' +
        '<p:notesSz cx="6858000" cy="9144000"/>' +
        '</p:presentation>';
      files['ppt/_rels/presentation.xml.rels'] =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
        newPresRels.join('') +
        '</Relationships>';
      files['ppt/slideMasters/slideMaster1.xml'] =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
        'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
        '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
        '</p:spTree></p:cSld>' +
        '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
        '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
        '</p:sldMaster>';
      files['ppt/slideMasters/_rels/slideMaster1.xml.rels'] =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
        '</Relationships>';
      files['ppt/theme/theme1.xml'] =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="REV2">' +
        '<a:themeElements>' +
        '<a:clrScheme name="REV2"><a:dk1><a:srgbClr val="0F172A"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>' +
        '<a:dk2><a:srgbClr val="1E3A8A"/></a:dk2><a:lt2><a:srgbClr val="F8FAFC"/></a:lt2>' +
        '<a:accent1><a:srgbClr val="0284C7"/></a:accent1><a:accent2><a:srgbClr val="10B981"/></a:accent2>' +
        '<a:accent3><a:srgbClr val="6366F1"/></a:accent3><a:accent4><a:srgbClr val="F59E0B"/></a:accent4>' +
        '<a:accent5><a:srgbClr val="EF4444"/></a:accent5><a:accent6><a:srgbClr val="64748B"/></a:accent6>' +
        '<a:hlink><a:srgbClr val="0284C7"/></a:hlink><a:folHlink><a:srgbClr val="6366F1"/></a:folHlink></a:clrScheme>' +
        `<a:fontScheme name="REV2"><a:majorFont><a:latin typeface="${xmlEsc(font)}"/><a:ea typeface=""/><a:cs typeface="${xmlEsc(font)}"/></a:majorFont>` +
        `<a:minorFont><a:latin typeface="${xmlEsc(font)}"/><a:ea typeface=""/><a:cs typeface="${xmlEsc(font)}"/></a:minorFont></a:fontScheme>` +
        '<a:fmtScheme name="REV2"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
        '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
        '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
        '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>' +
        '</a:themeElements></a:theme>';
      files['ppt/slideLayouts/slideLayout1.xml'] =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
        'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">' +
        '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
        '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
        '</p:spTree></p:cSld></p:sldLayout>';
      files['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
        '</Relationships>';
    }

    writeFiles(dir, files);
    createZip(dir, filePath);
    return { ok: true, path: filePath, theme, font, slidesWritten: list.length, totalSlides: total, imagesAdded };
  });
}

function asText(data) {
  return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
}

function inspectPptxSlide(filePath, slideNumber = 1) {
  return withTempDir((dir) => {
    extractZip(filePath, dir);
    const sPath = path.join(dir, `ppt/slides/slide${slideNumber}.xml`);
    if (!fs.existsSync(sPath)) throw new Error(`Slide ${slideNumber} not found in ${filePath}`);
    const xml = fs.readFileSync(sPath, 'utf8');
    const shapes = [];
    const spRe = /<p:(sp|pic)\b[\s\S]*?<\/p:\1>/gi;
    let m;
    while ((m = spRe.exec(xml))) {
      const blk = m[0];
      const tag = m[1];
      const idM = blk.match(/<p:cNvPr[^>]*id="(\d+)"[^>]*name="([^"]*)"/i);
      const offM = blk.match(/<a:off x="(-?\d+)" y="(-?\d+)"/i);
      const extM = blk.match(/<a:ext cx="(\d+)" cy="(\d+)"/i);
      const texts = [...blk.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/gi)].map((t) => xmlUnesc(t[1]).trim()).filter(Boolean);
      shapes.push({
        id: idM ? Number(idM[1]) : null,
        name: idM ? idM[2] : '',
        kind: /<a:audioFile\b/i.test(blk) ? 'audio' : tag,
        xPx: offM ? Math.round(Number(offM[1]) / 9525) : null,
        yPx: offM ? Math.round(Number(offM[2]) / 9525) : null,
        wPx: extM ? Math.round(Number(extM[1]) / 9525) : null,
        hPx: extM ? Math.round(Number(extM[2]) / 9525) : null,
        text: texts.join(' '),
        has3d: /<a:sp3d\b/i.test(blk),
        hasGrad: /<a:gradFill\b/i.test(blk),
      });
    }
    return {
      ok: true,
      slide: slideNumber,
      shapeCount: shapes.length,
      hasMorph: /p159:morph/i.test(xml),
      hasAudio: /<p:audio\b/i.test(xml),
      hasInteractiveTrigger: /nodeType="interactiveSeq"/i.test(xml),
      animationCount: (xml.match(/presetClass="/gi) || []).length,
      motionPathCount: (xml.match(/<p:animMotion\b/gi) || []).length,
      autoAdvanceMs: (() => { const a = xml.match(/advTm="(\d+)"/i); return a ? Number(a[1]) : 0; })(),
      shapes,
    };
  });
}

function addAudioToPptxSlide(filePath, slideNumber, audioPath, { volume = 0.9, delay = 0, loop = false, hideIcon = true } = {}) {
  const absAudio = path.resolve(audioPath);
  if (!fs.existsSync(absAudio)) throw new Error(`Audio file not found: ${absAudio}`);
  return withTempDir((dir) => {
    extractZip(filePath, dir);
    const sPath = path.join(dir, `ppt/slides/slide${slideNumber}.xml`);
    const rPath = path.join(dir, `ppt/slides/_rels/slide${slideNumber}.xml.rels`);
    const ctPath = path.join(dir, '[Content_Types].xml');
    if (!fs.existsSync(sPath)) throw new Error(`Slide ${slideNumber} not found in ${filePath}`);

    const ext = path.extname(absAudio).slice(1).toLowerCase() || 'wav';
    const mime = ext === 'mp3' ? 'audio/mpeg' : (ext === 'm4a' ? 'audio/mp4' : 'audio/wav');
    const mediaDir = path.join(dir, 'ppt/media');
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaName = `audio_inj_${slideNumber}_${Date.now()}.${ext}`;
    fs.copyFileSync(absAudio, path.join(mediaDir, mediaName));

    let ct = fs.readFileSync(ctPath, 'utf8');
    if (!new RegExp(`Extension="${ext}"`, 'i').test(ct)) {
      ct = ct.replace('</Types>', `<Default Extension="${ext}" ContentType="${mime}"/></Types>`);
      fs.writeFileSync(ctPath, ct, 'utf8');
    }

    let rels = fs.readFileSync(rPath, 'utf8');
    const rIds = [...rels.matchAll(/Id="rId(\d+)"/gi)].map((x) => Number(x[1]));
    const newRelId = `rId${(rIds.length ? Math.max(...rIds) : 1) + 1}`;
    rels = rels.replace('</Relationships>', `<Relationship Id="${newRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/audio" Target="../media/${mediaName}"/></Relationships>`);
    fs.writeFileSync(rPath, rels, 'utf8');

    let xml = fs.readFileSync(sPath, 'utf8');
    // Inject universal ECMA-376 <p:sndAc> into <p:transition> (plays in BOTH PowerPoint AND WPS!)
    const trMatch = xml.match(/<p:transition\b[\s\S]*?<\/p:transition>/i);
    if (trMatch) {
      xml = xml.replace(trMatch[0], injectTransitionSound(trMatch[0], newRelId, path.basename(absAudio), loop));
    } else {
      xml = xml.replace('</p:cSld>', `</p:cSld>${injectTransitionSound('', newRelId, path.basename(absAudio), loop)}`);
    }
    fs.writeFileSync(sPath, xml, 'utf8');
    createZip(dir, filePath);
    return { ok: true, path: filePath, slide: slideNumber, media: mediaName, relId: newRelId, mode: 'transitionSound' };
  });
}

function listOfficeParts(dir) {
  const out = [];
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else out.push(path.relative(dir, full).replace(/\\/g, '/'));
    }
  };
  walk(dir);
  return out.sort();
}

function readOfficeXml(filePath, { part = '', slideNumber = 0 } = {}) {
  return withTempDir((dir) => {
    extractZip(filePath, dir);
    const target = part
      ? String(part).replace(/^\/+/, '').replace(/\\/g, '/')
      : (slideNumber > 0 ? `ppt/slides/slide${slideNumber}.xml` : '');
    if (!target) {
      return { ok: true, path: filePath, parts: listOfficeParts(dir) };
    }
    const full = path.join(dir, target);
    if (!fs.existsSync(full)) {
      throw new Error(`Part not found: ${target}`);
    }
    const xml = fs.readFileSync(full, 'utf8');
    return { ok: true, path: filePath, part: target, bytes: Buffer.byteLength(xml, 'utf8'), xml };
  });
}

function writeOfficeXml(filePath, { part = '', slideNumber = 0, xml = '', find = '', replace = '' } = {}) {
  const target = part
    ? String(part).replace(/^\/+/, '').replace(/\\/g, '/')
    : (slideNumber > 0 ? `ppt/slides/slide${slideNumber}.xml` : '');
  if (!target) throw new Error('Specify "part" (e.g. "ppt/slides/slide1.xml") or "slideNumber".');
  if (!xml && !find) throw new Error('Provide either full "xml" or surgical "find" + "replace".');

  return withTempDir((dir) => {
    extractZip(filePath, dir);
    const full = path.join(dir, target);
    let nextXml = '';
    let replacements = 0;

    if (xml) {
      nextXml = String(xml);
      fs.mkdirSync(path.dirname(full), { recursive: true });
    } else {
      if (!fs.existsSync(full)) throw new Error(`Part not found: ${target}`);
      const cur = fs.readFileSync(full, 'utf8');
      const parts = cur.split(String(find));
      replacements = parts.length - 1;
      if (replacements === 0) throw new Error(`"find" text not found in ${target}`);
      nextXml = parts.join(String(replace ?? ''));
    }

    // Strict XML well-formedness check via PowerShell [xml] before overwriting file
    const tmpCheck = path.join(dir, '__xml_check__.tmp');
    fs.writeFileSync(tmpCheck, nextXml, 'utf8');
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `[void]([xml]([System.IO.File]::ReadAllText(${psQ(tmpCheck)}, [System.Text.Encoding]::UTF8)))`,
    ], { windowsHide: true });
    fs.unlinkSync(tmpCheck);

    fs.writeFileSync(full, nextXml, 'utf8');
    createZip(dir, filePath);
    return { ok: true, path: filePath, part: target, bytes: Buffer.byteLength(nextXml, 'utf8'), replacements };
  });
}

function registerOfficeTools(server, { z }) {
  server.tool(
    'office_info',
    'Inspect an Excel (.xlsx/.csv), Word (.docx), PowerPoint (.pptx), or text (.txt/.md) file and return a quick summary.',
    { path: z.string().describe('Absolute path to the file') },
    async ({ path: filePath }) => {
      const abs = path.resolve(filePath);
      const stat = fs.statSync(abs);
      const ext = path.extname(abs).toLowerCase();
      if (ext === '.xlsx') {
        const d = readXlsx(abs, { maxRows: 5 });
        return asText({ type: 'excel', size: stat.size, sheets: d.sheets, previewRows: d.rows });
      }
      if (ext === '.csv') {
        const rows = parseCsv(fs.readFileSync(abs, 'utf8'));
        return asText({ type: 'csv', size: stat.size, rowCount: rows.length, previewRows: rows.slice(0, 5) });
      }
      if (ext === '.docx') {
        const d = readDocx(abs, { maxChars: 600 });
        return asText({ type: 'word', size: stat.size, paragraphCount: d.paragraphCount, preview: d.text });
      }
      if (ext === '.pptx') {
        const d = readPptx(abs);
        return asText({ type: 'powerpoint', size: stat.size, slideCount: d.slideCount, slides: d.slides });
      }
      const txt = fs.readFileSync(abs, 'utf8');
      return asText({ type: 'text', size: stat.size, lines: txt.split(/\r?\n/).length, preview: txt.slice(0, 600) });
    }
  );

  server.tool(
    'excel_read',
    'Read rows and sheet names from an Excel (.xlsx) or CSV (.csv) file.',
    {
      path: z.string().describe('Absolute path to .xlsx or .csv file'),
      sheet: z.union([z.string(), z.number()]).optional().describe('Sheet name or 1-based index (xlsx only)'),
      maxRows: z.number().int().min(1).max(10000).optional().describe('Max rows to return (default 200)'),
    },
    async ({ path: filePath, sheet, maxRows }) => {
      const abs = path.resolve(filePath);
      if (path.extname(abs).toLowerCase() === '.csv') {
        const all = parseCsv(fs.readFileSync(abs, 'utf8'));
        const sliced = all.slice(0, maxRows || 200);
        return asText({ path: abs, sheets: ['CSV'], rowCount: all.length, returned: sliced.length, rows: sliced });
      }
      return asText(readXlsx(abs, { sheet, maxRows: maxRows || 200 }));
    }
  );

  server.tool(
    'excel_write',
    'Create, overwrite, or append rows to a styled Times New Roman Excel (.xlsx) or CSV (.csv) file. Supports real formulas ("=SUM(B2:B10)" or { formula: "SQRT(A2)" }), auto-width, styled navy header, and Unicode math from $...$.',
    {
      path: z.string().describe('Absolute path to output .xlsx or .csv file'),
      sheetName: z.string().optional().describe('Worksheet name (default Sheet1)'),
      rows: z.array(z.any()).describe('Array of row arrays or array of row objects'),
      append: z.boolean().optional().describe('Append to existing file instead of overwriting'),
      font: z.string().optional().describe('Font name (default "Times New Roman")'),
    },
    async ({ path: filePath, sheetName, rows, append, font }) => {
      const abs = path.resolve(filePath);
      if (path.extname(abs).toLowerCase() === '.csv') {
        let finalRows = normalizeRowsInput(rows);
        if (append && fs.existsSync(abs)) {
          const existing = parseCsv(fs.readFileSync(abs, 'utf8'));
          finalRows = [...existing, ...finalRows];
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, formatCsv(finalRows), 'utf8');
        return asText({ ok: true, path: abs, rowsWritten: finalRows.length });
      }
      return asText(writeXlsx(abs, { sheetName, rows, append, font: font || DEFAULT_FONT }));
    }
  );

  server.tool(
    'word_read',
    'Read paragraphs and math equation text from a Word (.docx) file.',
    {
      path: z.string().describe('Absolute path to .docx file'),
      maxChars: z.number().int().min(100).max(200000).optional().describe('Max characters to return (default 20000)'),
    },
    async ({ path: filePath, maxChars }) => asText(readDocx(path.resolve(filePath), { maxChars: maxChars || 20000 }))
  );

  server.tool(
    'word_write',
    'Create or losslessly append to a professionally formatted Word (.docx) document using unified Times New Roman font, standard A4 margins, generous spacing, styled tables, and NATIVE OpenXML Math (OMML — true stacked fractions, roots, powers, integrals, matrices, systems of equations). Use $...$ inline, $$...$$ display, or { type: "math", latex: "..." }.',
    {
      path: z.string().describe('Absolute path to output .docx file'),
      title: z.string().optional().describe('Optional centered H1 title'),
      font: z.string().optional().describe('Font name (default "Times New Roman")'),
      paragraphs: z.array(z.union([
        z.string(),
        z.object({ type: z.enum(['h1', 'h2', 'p', 'bullet', 'spacer', 'pagebreak']), text: z.string().optional() }),
        z.object({ type: z.literal('math'), latex: z.string(), inline: z.boolean().optional() }),
        z.object({ type: z.literal('options'), items: z.array(z.string()), columns: z.number().optional() }),
        z.object({ type: z.literal('table'), headers: z.array(z.any()).optional(), rows: z.array(z.array(z.any())), borderless: z.boolean().optional() }),
      ])).describe('Ordered blocks of text, headings, bullets, math equations, borderless multiple-choice options, tables, spacers, or pagebreaks'),
      append: z.boolean().optional().describe('Losslessly append to existing .docx without destroying equations/tables'),
    },
    async ({ path: filePath, title, paragraphs, append, font }) =>
      asText(writeDocx(path.resolve(filePath), { title, paragraphs, append, font: font || DEFAULT_FONT }))
  );

  server.tool(
    'word_replace',
    'Find and replace text (including inside math equations!) in an existing Word (.docx) document without breaking styles or equations.',
    {
      path: z.string().describe('Absolute path to .docx file'),
      find: z.string().describe('Text to find'),
      replace: z.string().describe('Replacement text'),
    },
    async ({ path: filePath, find, replace }) => asText(replaceInDocx(path.resolve(filePath), find, replace))
  );

  server.tool(
    'pptx_read',
    'Read all slides (titles, texts, image count, transitions, animations) from a PowerPoint (.pptx) presentation.',
    { path: z.string().describe('Absolute path to .pptx file') },
    async ({ path: filePath }) => asText(readPptx(path.resolve(filePath)))
  );

  server.tool(
    'pptx_write',
    'Create or append to a modern 16:9 PowerPoint (.pptx) presentation with unified Times New Roman font, color themes (ocean/emerald/slate/warm), automatic 2-column layout with embedded images (local path OR imageUrl downloaded from the web!), native OMML math equations, 28 slide transitions (including morph/morphWord/morphChar, push/wipe/split/cover/uncover/zoom/wheel/diamond/circle/blinds/checker/dissolve/strips/randomBar/none), autoAdvanceMs timer, and 39 auto-starting ECMA-376 in-slide element animations across all 4 categories: Entrance (appear/fade/fly/flyLeft/flyRight/flyTop/wipe/wipeLeft/wipeUp/wipeDown/zoom/float/split/wheel/blinds/bounce/swivel), Emphasis (spin/spinCCW/teeter/pulse/growShrink/flash), Exit (disappear/fadeOut/flyOut/wipeOut/wipeOutLeft/wipeOutRight/zoomOut/shrinkOut), and Motion Paths (moveRight/moveLeft/moveUp/moveDown/moveDiag/moveCircle/moveBounce).',
    {
      path: z.string().describe('Absolute path to output .pptx file'),
      theme: z.enum(['ocean', 'emerald', 'slate', 'warm']).optional().describe('Modern color theme (default "ocean")'),
      font: z.string().optional().describe('Font name (default "Times New Roman")'),
      append: z.boolean().optional().describe('Losslessly append new slides to an existing .pptx'),
      slides: z.array(z.object({
        title: z.string().optional(),
        subtitle: z.string().optional(),
        layout: z.enum(['title', 'content']).optional(),
        bg: z.string().optional().describe('Custom slide background hex color (e.g. "0F172A")'),
        bullets: z.array(z.string()).optional(),
        body: z.string().optional(),
        equation: z.string().optional(),
        image: z.string().optional().describe('Local file path OR https:// URL to embed on the right column'),
        imageUrl: z.string().optional().describe('Alias for remote image URL'),
        shapes: z.array(z.object({
          id: z.number().optional(),
          name: z.string().optional(),
          type: z.string().optional().describe('OOXML preset geometry: rect, roundRect, ellipse, triangle, rtTriangle, diamond, trapezoid, parallelogram, pentagon, hexagon, octagon, star4, star5, star6, heart, cloud, sun, moon, lightningBolt, rightArrow, leftArrow, upArrow, downArrow, wave, pie, chord'),
          x: z.number().describe('X position on 1280x720 canvas (or EMU when emu:true)'),
          y: z.number().describe('Y position on 1280x720 canvas (or EMU when emu:true)'),
          w: z.number().describe('Width on 1280x720 canvas'),
          h: z.number().describe('Height on 1280x720 canvas'),
          emu: z.boolean().optional(),
          fill: z.string().optional().describe('Hex fill color (or "none")'),
          opacity: z.number().optional().describe('0..1 opacity'),
          border: z.string().optional(),
          borderW: z.number().optional(),
          rot: z.number().optional().describe('Rotation in degrees'),
          flipH: z.boolean().optional(),
          flipV: z.boolean().optional(),
          radius: z.number().optional(),
          text: z.string().optional(),
          fontSize: z.number().optional(),
          bold: z.boolean().optional(),
          color: z.string().optional(),
          align: z.enum(['l', 'ctr', 'r']).optional(),
          src: z.string().optional().describe('Local path or https:// URL when type="image"'),
          grad: z.object({
            type: z.enum(['linear', 'radial']).optional(),
            angle: z.number().optional(),
            colors: z.array(z.union([z.string(), z.object({ color: z.string(), pos: z.number().optional(), opacity: z.number().optional() })])),
          }).optional().describe('Smooth multi-stop gradient fill'),
          shadow: z.union([z.boolean(), z.object({ blur: z.number().optional(), dist: z.number().optional(), dir: z.number().optional(), color: z.string().optional(), alpha: z.number().optional() })]).optional(),
          glow: z.union([z.boolean(), z.object({ radius: z.number().optional(), color: z.string().optional(), alpha: z.number().optional() })]).optional(),
          d3: z.union([z.boolean(), z.object({ depth: z.number().optional(), bevelW: z.number().optional(), bevelH: z.number().optional(), bevelT: z.string().optional(), bevelB: z.string().optional(), material: z.string().optional(), camera: z.string().optional(), rig: z.string().optional(), rotX: z.number().optional(), rotY: z.number().optional(), rotZ: z.number().optional(), extColor: z.string().optional() })]).optional().describe('True OOXML 3D bevel, extrusion depth, material & camera lighting'),
        })).optional().describe('Draw real 3D/2D vector scenes, ships, landscapes, explosions, UI on a 1280x720 canvas and animate them by id!'),
        transition: z.string().optional().describe('Transition name: morph, morphWord, morphChar, fade, push, pushRight, pushUp, pushDown, wipe, wipeLeft, wipeUp, wipeDown, split, splitHorz, cover, coverRight, uncover, randomBar, randomBarVert, zoom, zoomOut, blinds, checker, circle, diamond, dissolve, strips, wheel, none'),
        autoAdvanceMs: z.number().optional().describe('Optional auto-advance slide duration in milliseconds'),
        animation: z.string().optional().describe('Preset animation applied staggered to slide shapes (e.g. fade, fly, wipe, zoom, float, bounce, swivel, wheel, split, spin, pulse, teeter, moveRight, moveCircle, moveBounce, fadeOut, shrinkOut, none)'),
        animations: z.array(z.object({
          spid: z.number(),
          type: z.string(),
          dur: z.number().optional(),
          delay: z.number().optional(),
          path: z.string().optional(),
          by: z.number().optional(),
          scaleX: z.number().optional(),
          scaleY: z.number().optional(),
          autoRev: z.boolean().optional(),
          accel: z.number().optional().describe('Smooth start easing 0..1 (e.g. 0.4)'),
          decel: z.number().optional().describe('Smooth end easing 0..1 (e.g. 0.4)'),
          repeat: z.union([z.boolean(), z.number(), z.literal('indefinite')]).optional().describe('Loop animation continuously (true/"indefinite" or repeat count)'),
          trigger: z.enum(['withPrevious', 'afterPrevious', 'onClick']).optional().describe('Conditional trigger mode in mainSeq'),
        })).optional().describe('Fine-grained per-shape animation specs'),
        audio: z.array(z.union([z.string(), z.object({
          src: z.string().describe('Absolute path to .wav / .mp3 / .m4a file'),
          volume: z.number().optional().describe('0..1 (default 0.9)'),
          delay: z.number().optional().describe('Delay in ms before auto-playing'),
          loop: z.boolean().optional(),
          hideIcon: z.boolean().optional().describe('Hide speaker icon off-slide (default true)'),
        })])).optional().describe('Embedded auto-playing SFX/BGM audio tracks inside the slide'),
        triggers: z.array(z.object({
          onClickSpid: z.number().describe('Shape ID that acts as the click trigger button'),
          effects: z.array(z.object({
            spid: z.number(),
            type: z.string(),
            dur: z.number().optional(),
            delay: z.number().optional(),
            path: z.string().optional(),
            by: z.number().optional(),
            scaleX: z.number().optional(),
            scaleY: z.number().optional(),
            autoRev: z.boolean().optional(),
            trigger: z.enum(['withPrevious', 'afterPrevious']).optional(),
          })),
        })).optional().describe('Interactive conditional animations (ECMA-376 interactiveSeq: clicking onClickSpid triggers effects on the SAME slide)'),
      })).describe('Slides to create or append'),
    },
    async ({ path: filePath, slides, theme, font, append }) =>
      asText(await writePptx(path.resolve(filePath), slides, { theme: theme || 'ocean', font: font || DEFAULT_FONT, append: Boolean(append) }))
  );

  server.tool(
    'pptx_inspect_slide',
    'Deeply inspect a single slide inside an existing .pptx: returns every shape id, name, kind (sp/pic/audio), px bounds, text, 3D/gradient flags, Morph/Audio/Trigger flags, and animation/motionPath counts.',
    {
      path: z.string().describe('Absolute path to .pptx file'),
      slideNumber: z.number().describe('1-based slide number'),
    },
    async ({ path: filePath, slideNumber }) => asText(inspectPptxSlide(path.resolve(filePath), slideNumber))
  );

  server.tool(
    'pptx_add_audio',
    'Inject an auto-playing .wav / .mp3 / .m4a audio track (BGM or SFX) directly into any slide of an existing .pptx file.',
    {
      path: z.string().describe('Absolute path to .pptx file'),
      slideNumber: z.number().describe('1-based slide number'),
      audioPath: z.string().describe('Absolute path to audio file'),
      volume: z.number().optional(),
      delay: z.number().optional(),
      loop: z.boolean().optional(),
      hideIcon: z.boolean().optional(),
    },
    async ({ path: filePath, slideNumber, audioPath, volume, delay, loop, hideIcon }) =>
      asText(addAudioToPptxSlide(path.resolve(filePath), slideNumber, audioPath, { volume, delay, loop, hideIcon }))
  );

  server.tool(
    'pptx_read_xml',
    'Raw OOXML escape hatch: list all internal ZIP parts of a .pptx/.docx/.xlsx, or read the exact raw XML of any part (e.g. "ppt/slides/slide1.xml", "ppt/slides/_rels/slide1.xml.rels", "word/document.xml").',
    {
      path: z.string().describe('Absolute path to .pptx, .docx, or .xlsx file'),
      part: z.string().optional().describe('Internal ZIP path to read; omit to list all parts'),
      slideNumber: z.number().optional().describe('Shortcut: 1-based slide number (reads ppt/slides/slideN.xml)'),
    },
    async ({ path: filePath, part, slideNumber }) =>
      asText(readOfficeXml(path.resolve(filePath), { part, slideNumber }))
  );

  server.tool(
    'pptx_write_xml',
    'Raw OOXML escape hatch: write full XML OR surgically find/replace inside any internal XML part of a .pptx/.docx/.xlsx (validates XML strictly with [xml] parser before saving, uses forward-slash ZIP paths).',
    {
      path: z.string().describe('Absolute path to .pptx, .docx, or .xlsx file'),
      part: z.string().optional().describe('Internal ZIP path to edit (e.g. "ppt/slides/slide1.xml")'),
      slideNumber: z.number().optional().describe('Shortcut: 1-based slide number'),
      xml: z.string().optional().describe('Full replacement XML content (creates part if missing)'),
      find: z.string().optional().describe('Exact substring to find for surgical patching'),
      replace: z.string().optional().describe('Replacement string for surgical patching'),
    },
    async ({ path: filePath, part, slideNumber, xml, find, replace }) =>
      asText(writeOfficeXml(path.resolve(filePath), { part, slideNumber, xml, find, replace }))
  );

  server.tool(
    'txt_append',
    'Append text/notes/log lines to a .txt, .md, .log, or .csv file (creates the file if missing).',
    {
      path: z.string().describe('Absolute path to text file'),
      content: z.string().describe('Text to append'),
      newline: z.boolean().optional().describe('Add trailing newline (default true)'),
    },
    async ({ path: filePath, content, newline = true }) => {
      const abs = path.resolve(filePath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.appendFileSync(abs, content + (newline ? '\r\n' : ''), 'utf8');
      return asText({ ok: true, path: abs, bytes: fs.statSync(abs).size });
    }
  );
}

module.exports = {
  registerOfficeTools,
  readXlsx,
  writeXlsx,
  readDocx,
  writeDocx,
  replaceInDocx,
  readPptx,
  writePptx,
  inspectPptxSlide,
  addAudioToPptxSlide,
  readOfficeXml,
  writeOfficeXml,
  getTransitionXml,
  buildEntranceTimingXml,
  buildInteractiveSeqXml,
  TRANSITION_XML,
  ANIM_PRESETS,
};
