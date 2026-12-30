'use strict';

/**
 * Zero-dependency Microsoft Office & TXT MCP tools for REV 2.
 * Supports:
 *  - Excel (.xlsx, .csv): read sheets/rows, write/create, append rows
 *  - Word (.docx): read text/paragraphs, write/create (h1/h2/p/bullet), append, find/replace
 *  - PowerPoint (.pptx): read slides/text, create 16:9 widescreen slides with titles & bullets
 *  - TXT (.txt, .md, .log): quick append helper (alongside read_file/write_file/edit_file)
 *
 * Uses built-in .NET System.IO.Compression.ZipFile via PowerShell on Windows — works even
 * when Microsoft Office is NOT installed and adds 0 bytes of npm dependencies.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { latexToOmml, splitMathSegments, renderUnicodeMathInText } = require('./office-math');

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
  runPs(
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
    `[System.IO.Compression.ZipFile]::CreateFromDirectory(${psQ(srcDir)}, ${psQ(zipPath)})`
  );
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-office-'));
  try {
    return fn(dir);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

function writeFiles(root, filesMap) {
  for (const [rel, content] of Object.entries(filesMap)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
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
// Excel (.xlsx) helpers
// ---------------------------------------------------------------------------
function colToIdx(ref) {
  const letters = String(ref || '').replace(/\d+/g, '').toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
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
  if (Array.isArray(rows[0])) {
    return rows.map((r) => (Array.isArray(r) ? r : [r]));
  }
  if (typeof rows[0] === 'object' && rows[0] !== null) {
    const headers = [...new Set(rows.flatMap((o) => Object.keys(o || {})))];
    return [headers, ...rows.map((o) => headers.map((h) => (o && o[h] !== undefined ? o[h] : '')))];
  }
  return rows.map((v) => [v]);
}

function writeXlsx(filePath, { sheetName = 'Sheet1', rows = [], append = false } = {}) {
  let finalRows = normalizeRowsInput(rows);
  if (append && fs.existsSync(filePath)) {
    const existing = readXlsx(filePath, { maxRows: 50000 }).rows || [];
    const newData = Array.isArray(rows) && rows.length && typeof rows[0] === 'object' && !Array.isArray(rows[0]) && existing.length
      ? normalizeRowsInput(rows).slice(1)
      : finalRows;
    finalRows = [...existing, ...newData];
  }

  const cleanSheet = String(sheetName || 'Sheet1').replace(/[:\\/?*\[\]]/g, '').slice(0, 31) || 'Sheet1';
  const rowsXml = finalRows.map((row, ri) => {
    const rNum = ri + 1;
    const cellsXml = row.map((val, ci) => {
      const ref = `${idxToCol(ci)}${rNum}`;
      // Real Excel formula cell: { formula: "SUM(B2:B10)" } OR string starting with "="
      if (val && typeof val === 'object' && typeof val.formula === 'string') {
        const fText = val.formula.replace(/^=/, '');
        return `<c r="${ref}"><f>${xmlEsc(fText)}</f></c>`;
      }
      if (typeof val === 'string' && val.startsWith('=') && val.length > 1) {
        return `<c r="${ref}"><f>${xmlEsc(val.slice(1))}</f></c>`;
      }
      if (typeof val === 'number' && Number.isFinite(val)) {
        return `<c r="${ref}"><v>${val}</v></c>`;
      }
      if (typeof val === 'boolean') {
        return `<c r="${ref}" t="b"><v>${val ? 1 : 0}</v></c>`;
      }
      // Convert any $...$ LaTeX math in text cells to crisp Unicode math (x², √x, ÷, ×, ≤, π, ½...)
      const displayStr = renderUnicodeMathInText(String(val ?? ''));
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(displayStr)}</t></is></c>`;
    }).join('');
    return `<row r="${rNum}">${cellsXml}</row>`;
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
        '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
        '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>' +
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
        '</styleSheet>',
      'xl/worksheets/sheet1.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        `<sheetData>${rowsXml}</sheetData>` +
        '</worksheet>',
    });
    createZip(dir, filePath);
  });
  return { ok: true, path: filePath, sheet: cleanSheet, rowsWritten: finalRows.length };
}

// ---------------------------------------------------------------------------
// Word (.docx) helpers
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

function makeDocxRunXml(text, rPrXml = '') {
  return `<w:r>${rPrXml ? `<w:rPr>${rPrXml}</w:rPr>` : ''}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`;
}

function makeDocxInlineContentXml(rawText, rPrXml = '') {
  const segs = splitMathSegments(rawText);
  if (!segs.length) return makeDocxRunXml('', rPrXml);
  return segs.map((seg) => {
    if (seg.kind === 'math' || seg.kind === 'display_math') {
      return latexToOmml(seg.value);
    }
    return makeDocxRunXml(seg.value, rPrXml);
  }).join('');
}

function makeDocxParagraphXml(item) {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) {
      return `<w:p><w:pPr><w:jc w:val="center"/></w:pPr><m:oMathPara>${latexToOmml(trimmed.slice(2, -2))}</m:oMathPara></w:p>`;
    }
    return `<w:p>${makeDocxInlineContentXml(item)}</w:p>`;
  }
  const type = String(item?.type || 'p').toLowerCase();
  if (type === 'math') {
    const latex = String(item?.latex ?? item?.text ?? '');
    if (item?.inline) return `<w:p>${latexToOmml(latex)}</w:p>`;
    return `<w:p><w:pPr><w:jc w:val="center"/></w:pPr><m:oMathPara>${latexToOmml(latex)}</m:oMathPara></w:p>`;
  }
  if (type === 'table') {
    const headers = Array.isArray(item?.headers) ? item.headers : [];
    const rows = Array.isArray(item?.rows) ? item.rows : [];
    const mkCell = (cellVal, isHead) => {
      const rPr = isHead ? '<w:b/>' : '';
      return `<w:tc><w:tcPr><w:tcW w:w="2200" w:type="dxa"/></w:tcPr><w:p>${makeDocxInlineContentXml(String(cellVal ?? ''), rPr)}</w:p></w:tc>`;
    };
    const headXml = headers.length ? `<w:tr>${headers.map((h) => mkCell(h, true)).join('')}</w:tr>` : '';
    const bodyRowsXml = rows.map((r) => `<w:tr>${(Array.isArray(r) ? r : [r]).map((c) => mkCell(c, false)).join('')}</w:tr>`).join('');
    const tblPr = '<w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="auto"/><w:left w:val="single" w:sz="4" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:color="auto"/><w:right w:val="single" w:sz="4" w:color="auto"/><w:insideH w:val="single" w:sz="4" w:color="auto"/><w:insideV w:val="single" w:sz="4" w:color="auto"/></w:tblBorders></w:tblPr>';
    return `<w:tbl>${tblPr}${headXml}${bodyRowsXml}</w:tbl>`;
  }
  const txt = String(item?.text ?? '');
  if (type === 'h1') {
    return `<w:p>${makeDocxInlineContentXml(txt, '<w:b/><w:sz w:val="36"/><w:szCs w:val="36"/>')}</w:p>`;
  }
  if (type === 'h2') {
    return `<w:p>${makeDocxInlineContentXml(txt, '<w:b/><w:sz w:val="28"/><w:szCs w:val="28"/>')}</w:p>`;
  }
  if (type === 'bullet') {
    return `<w:p>${makeDocxInlineContentXml(`• ${txt}`)}</w:p>`;
  }
  return `<w:p>${makeDocxInlineContentXml(txt)}</w:p>`;
}

function writeDocx(filePath, { title, paragraphs = [], append = false } = {}) {
  let items = Array.isArray(paragraphs) ? [...paragraphs] : [];
  if (title) items.unshift({ type: 'h1', text: title });
  if (append && fs.existsSync(filePath)) {
    const existing = readDocx(filePath, { maxChars: 200000 }).paragraphs || [];
    items = [...existing, ...items];
  }
  const bodyXml = items.map(makeDocxParagraphXml).join('') +
    '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>';

  withTempDir((dir) => {
    writeFiles(dir, {
      '[Content_Types].xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>',
      '_rels/.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
      'word/document.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
        'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">' +
        `<w:body>${bodyXml}</w:body>` +
        '</w:document>',
    });
    createZip(dir, filePath);
  });
  return { ok: true, path: filePath, paragraphsWritten: items.length };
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
    const updated = xml.replace(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/gi, (full, inner) => {
      if (!inner.includes(needle)) return full;
      const parts = inner.split(needle);
      count += parts.length - 1;
      return full.replace(inner, parts.join(repl));
    });
    fs.writeFileSync(docPath, updated, 'utf8');
    createZip(dir, filePath);
    return { ok: true, path: filePath, replacements: count };
  });
}

// ---------------------------------------------------------------------------
// PowerPoint (.pptx) helpers
// ---------------------------------------------------------------------------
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
      return { index: idx + 1, file: f, title: texts[0] || '', texts };
    });
    return { path: filePath, slideCount: slides.length, slides };
  });
}

function buildPptxParagraphRuns(rawLine, rPrAttrs = 'lang="en-US" sz="2200"') {
  const segs = splitMathSegments(rawLine);
  if (!segs.length) return `<a:r><a:rPr ${rPrAttrs}/><a:t></a:t></a:r>`;
  return segs.map((seg) => {
    if (seg.kind === 'math' || seg.kind === 'display_math') {
      return `<a14:m>${latexToOmml(seg.value)}</a14:m>`;
    }
    return `<a:r><a:rPr ${rPrAttrs}/><a:t>${xmlEsc(seg.value)}</a:t></a:r>`;
  }).join('');
}

function buildSlideXml(slide) {
  const title = String(slide?.title || '');
  const lines = [];
  if (slide?.body) lines.push(...String(slide.body).split(/\r?\n/).filter(Boolean));
  if (Array.isArray(slide?.bullets)) lines.push(...slide.bullets.map((b) => `• ${String(b)}`));
  if (slide?.equation) lines.push(`$$${String(slide.equation).replace(/^\$\$|\$\$$/g, '')}$$`);
  const bodyParas = (lines.length ? lines : ['']).map((ln) =>
    `<a:p>${buildPptxParagraphRuns(ln, 'lang="en-US" sz="2200"')}</a:p>`
  ).join('');

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" ' +
    'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:spTree>' +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    // Title shape
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="10820400" cy="1143000"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
    '<p:txBody><a:bodyPr/><a:lstStyle/>' +
    `<a:p>${buildPptxParagraphRuns(title, 'lang="en-US" sz="3600" b="1"')}</a:p>` +
    '</p:txBody></p:sp>' +
    // Body shape
    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="685800" y="1828800"/><a:ext cx="10820400" cy="4419600"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
    '<p:txBody><a:bodyPr/><a:lstStyle/>' + bodyParas + '</p:txBody></p:sp>' +
    '</p:spTree></p:cSld></p:sld>'
  );
}

function writePptx(filePath, slides = []) {
  const list = Array.isArray(slides) && slides.length ? slides : [{ title: 'Slide 1', bullets: [] }];
  const files = {};
  const slideOverrides = [];
  const presRels = [];
  const sldIds = [];

  list.forEach((s, idx) => {
    const num = idx + 1;
    files[`ppt/slides/slide${num}.xml`] = buildSlideXml(s);
    files[`ppt/slides/_rels/slide${num}.xml.rels`] =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
      '</Relationships>';
    slideOverrides.push(
      `<Override PartName="/ppt/slides/slide${num}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    );
    presRels.push(
      `<Relationship Id="rId${num + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${num}.xml"/>`
    );
    sldIds.push(`<p:sldId id="${255 + num}" r:id="rId${num + 1}"/>`);
  });

  files['[Content_Types].xml'] =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
    slideOverrides.join('') +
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
    `<p:sldIdLst>${sldIds.join('')}</p:sldIdLst>` +
    '<p:sldSz cx="12192000" cy="6858000" type="screen16x9"/>' +
    '<p:notesSz cx="6858000" cy="9144000"/>' +
    '</p:presentation>';

  files['ppt/_rels/presentation.xml.rels'] =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
    presRels.join('') +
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
    '</Relationships>';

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

  withTempDir((dir) => {
    writeFiles(dir, files);
    createZip(dir, filePath);
  });
  return { ok: true, path: filePath, slidesWritten: list.length };
}

function asText(data) {
  return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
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
        return asText({ type: 'powerpoint', size: stat.size, slideCount: d.slideCount, titles: d.slides.map((s) => s.title) });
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
    'Create, overwrite, or append rows to an Excel (.xlsx) or CSV (.csv) file. Supports real formulas (strings starting with "=" or { formula: "SUM(B2:B10)" }) and LaTeX math symbols ($...$ converted to crisp Unicode math like x², √x, ÷, ×, ≤, π, ½).',
    {
      path: z.string().describe('Absolute path to output .xlsx or .csv file'),
      sheetName: z.string().optional().describe('Worksheet name (default Sheet1)'),
      rows: z.array(z.any()).describe('Array of row arrays or array of row objects'),
      append: z.boolean().optional().describe('Append to existing file instead of overwriting'),
    },
    async ({ path: filePath, sheetName, rows, append }) => {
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
      return asText(writeXlsx(abs, { sheetName, rows, append }));
    }
  );

  server.tool(
    'word_read',
    'Read paragraphs and text content from a Word (.docx) file.',
    {
      path: z.string().describe('Absolute path to .docx file'),
      maxChars: z.number().int().min(100).max(200000).optional().describe('Max characters to return (default 20000)'),
    },
    async ({ path: filePath, maxChars }) => asText(readDocx(path.resolve(filePath), { maxChars: maxChars || 20000 }))
  );

  server.tool(
    'word_write',
    'Create or append to a Word (.docx) document with headings, paragraphs, bullets, tables, and NATIVE OpenXML Math equations (OMML — true stacked fractions, roots, powers, subscripts, integrals, matrices, systems of equations, Greek symbols — NOT slashes!). Use inline $...$, display $$...$$, or { type: "math", latex: "\\\\frac{a}{b}" }.',
    {
      path: z.string().describe('Absolute path to output .docx file'),
      title: z.string().optional().describe('Optional H1 document title'),
      paragraphs: z.array(z.union([
        z.string(),
        z.object({ type: z.enum(['h1', 'h2', 'p', 'bullet']), text: z.string() }),
        z.object({ type: z.literal('math'), latex: z.string(), inline: z.boolean().optional() }),
        z.object({ type: z.literal('table'), headers: z.array(z.any()).optional(), rows: z.array(z.array(z.any())) }),
      ])).describe('Strings (supports $...$ and $$...$$ LaTeX math), text blocks, { type: "math", latex }, or { type: "table", headers, rows }'),
      append: z.boolean().optional().describe('Append to existing .docx instead of overwriting'),
    },
    async ({ path: filePath, title, paragraphs, append }) => asText(writeDocx(path.resolve(filePath), { title, paragraphs, append }))
  );

  server.tool(
    'word_replace',
    'Find and replace text inside an existing Word (.docx) document.',
    {
      path: z.string().describe('Absolute path to .docx file'),
      find: z.string().describe('Text to find'),
      replace: z.string().describe('Replacement text'),
    },
    async ({ path: filePath, find, replace }) => asText(replaceInDocx(path.resolve(filePath), find, replace))
  );

  server.tool(
    'pptx_read',
    'Read all slides (titles and text runs) from a PowerPoint (.pptx) presentation.',
    { path: z.string().describe('Absolute path to .pptx file') },
    async ({ path: filePath }) => asText(readPptx(path.resolve(filePath)))
  );

  server.tool(
    'pptx_write',
    'Create a 16:9 PowerPoint (.pptx) presentation with title, bullets, body, and NATIVE OpenXML Math equations (OMML — true stacked fractions, square roots, powers, integrals, matrices). Use $...$, $$...$$, or slide.equation.',
    {
      path: z.string().describe('Absolute path to output .pptx file'),
      slides: z.array(z.object({
        title: z.string(),
        bullets: z.array(z.string()).optional(),
        body: z.string().optional(),
        equation: z.string().optional(),
      })).describe('Slides to create (all text fields support $...$ and $$...$$ LaTeX math)'),
    },
    async ({ path: filePath, slides }) => asText(writePptx(path.resolve(filePath), slides))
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
};
