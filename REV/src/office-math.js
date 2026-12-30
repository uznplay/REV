'use strict';

/**
 * Zero-dependency LaTeX -> OpenXML Math (OMML) & Unicode converter for teachers.
 * Supports:
 *  - Fractions: \frac{a}{b}, \dfrac{a}{b}, \tfrac{a}{b} -> native <m:f>
 *  - Radicals: \sqrt{x}, \sqrt[n]{x} -> native <m:rad>
 *  - Powers & Subscripts: x^2, x^{n+1}, x_1, x_1^2 -> native <m:sSup>, <m:sSub>, <m:sSubSup>
 *  - N-ary operators: \sum, \prod, \int, \lim -> native <m:nary>
 *  - Matrices & systems: pmatrix, bmatrix, vmatrix, cases -> native <m:d> + <m:m>
 *  - Delimiters: \left( ... \right), \left[ ... \right], \left\{ ... \right\}, \left| ... \right|
 *  - Accents & overbars: \vec{a}, \hat{x}, \bar{x}, \overline{AB}
 *  - Greek letters, math operators (\div, \times, \pm, \le, \ge, \ne, \approx, \Rightarrow, ...)
 *  - Unicode fallback (`latexToUnicode`) for Excel cells and plain-text previews.
 */

function xmlEsc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const SYMBOLS = {
  // Arithmetic & relations
  div: '÷', times: '×', cdot: '·', ast: '∗', pm: '±', mp: '∓',
  le: '≤', leq: '≤', leqslant: '≤',
  ge: '≥', geq: '≥', geqslant: '≥',
  ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼', propto: '∝',
  infty: '∞', partial: '∂', nabla: '∇',
  // Logic & sets
  in: '∈', notin: '∉', ni: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
  cup: '∪', cap: '∩', setminus: '∖', emptyset: '∅', varnothing: '∅',
  forall: '∀', exists: '∃', nexists: '∄', neg: '¬', land: '∧', lor: '∨',
  // Arrows
  to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⇔', implies: '⇒',
  mapsto: '↦', uparrow: '↑', downarrow: '↓',
  // Geometry
  angle: '∠', measuredangle: '∡', triangle: '△', perp: '⊥', parallel: '∥',
  cong: '≅', degree: '°', circ: '∘',
  // Misc
  ldots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱', therefore: '∴', because: '∵',
  quad: '  ', qquad: '    ', ',': ' ', ';': ' ', ':': ' ', '!': '',
  // Greek lowercase
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
  rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'ϕ',
  chi: 'χ', psi: 'ψ', omega: 'ω',
  // Greek uppercase
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ',
  Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  // Number sets
  mathbbR: 'ℝ', mathbbN: 'ℕ', mathbbZ: 'ℤ', mathbbQ: 'ℚ', mathbbC: 'ℂ',
};

const OPERATORS = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
  'sinh', 'cosh', 'tanh', 'log', 'ln', 'lg', 'exp', 'max', 'min', 'sup', 'inf', 'mod', 'gcd', 'det',
]);

const NARY_OPS = {
  sum: '∑',
  prod: '∏',
  int: '∫',
  iint: '∬',
  iiint: '∭',
  oint: '∮',
  lim: 'lim',
};

const SUP_MAP = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', 'n': 'ⁿ', 'i': 'ⁱ',
};
const SUB_MAP = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎', 'a': 'ₐ', 'e': 'ₑ', 'i': 'ᵢ', 'j': 'ⱼ', 'k': 'ₖ', 'n': 'ₙ', 'x': 'ₓ',
};

function mRun(text, { upright = false } = {}) {
  const rPr = upright ? '<m:rPr><m:nor/></m:rPr>' : '';
  return `<m:r>${rPr}<m:t xml:space="preserve">${xmlEsc(text)}</m:t></m:r>`;
}

function makeParser(src) {
  let i = 0;
  const s = String(src || '');

  const skipWs = () => {
    while (i < s.length && /\s/.test(s[i])) i += 1;
  };

  const readBraced = () => {
    skipWs();
    if (s[i] !== '{') return null;
    i += 1;
    let depth = 1;
    const start = i;
    while (i < s.length && depth > 0) {
      if (s[i] === '\\' && i + 1 < s.length) { i += 2; continue; }
      if (s[i] === '{') depth += 1;
      else if (s[i] === '}') depth -= 1;
      if (depth > 0) i += 1;
    }
    const content = s.slice(start, i);
    if (s[i] === '}') i += 1;
    return content;
  };

  const readBracket = () => {
    skipWs();
    if (s[i] !== '[') return null;
    i += 1;
    let depth = 1;
    const start = i;
    while (i < s.length && depth > 0) {
      if (s[i] === '\\' && i + 1 < s.length) { i += 2; continue; }
      if (s[i] === '[') depth += 1;
      else if (s[i] === ']') depth -= 1;
      if (depth > 0) i += 1;
    }
    const content = s.slice(start, i);
    if (s[i] === ']') i += 1;
    return content;
  };

  const readCommand = () => {
    i += 1; // skip '\'
    if (i >= s.length) return '';
    if (!/[a-zA-Z]/.test(s[i])) {
      const ch = s[i];
      i += 1;
      return ch;
    }
    const start = i;
    while (i < s.length && /[a-zA-Z]/.test(s[i])) i += 1;
    return s.slice(start, i);
  };

  const readAtom = () => {
    skipWs();
    if (i >= s.length) return '';
    const ch = s[i];
    if (ch === '{') {
      const inner = readBraced();
      return parseExpr(inner);
    }
    if (ch === '\\') {
      const cmd = readCommand();
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        const num = readBraced() ?? readSingleArg();
        const den = readBraced() ?? readSingleArg();
        return `<m:f><m:num>${parseExpr(num)}</m:num><m:den>${parseExpr(den)}</m:den></m:f>`;
      }
      if (cmd === 'sqrt') {
        const deg = readBracket();
        const body = readBraced() ?? readSingleArg();
        if (deg !== null) {
          return `<m:rad><m:radPr><m:degHide m:val="0"/></m:radPr><m:deg>${parseExpr(deg)}</m:deg><m:e>${parseExpr(body)}</m:e></m:rad>`;
        }
        return `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>${parseExpr(body)}</m:e></m:rad>`;
      }
      if (cmd === 'vec') {
        const body = readBraced() ?? readSingleArg();
        return `<m:acc><m:accPr><m:chr m:val="⃗"/></m:accPr><m:e>${parseExpr(body)}</m:e></m:acc>`;
      }
      if (cmd === 'hat') {
        const body = readBraced() ?? readSingleArg();
        return `<m:acc><m:accPr><m:chr m:val="̂"/></m:accPr><m:e>${parseExpr(body)}</m:e></m:acc>`;
      }
      if (cmd === 'bar' || cmd === 'overline') {
        const body = readBraced() ?? readSingleArg();
        return `<m:bar><m:barPr><m:pos m:val="top"/></m:barPr><m:e>${parseExpr(body)}</m:e></m:bar>`;
      }
      if (cmd === 'underline') {
        const body = readBraced() ?? readSingleArg();
        return `<m:bar><m:barPr><m:pos m:val="bot"/></m:barPr><m:e>${parseExpr(body)}</m:e></m:bar>`;
      }
      if (cmd === 'text' || cmd === 'mathrm' || cmd === 'textrm') {
        const body = readBraced() ?? '';
        return mRun(body, { upright: true });
      }
      if (cmd === 'mathbb') {
        const body = (readBraced() ?? '').trim();
        return mRun(SYMBOLS[`mathbb${body}`] || body, { upright: true });
      }
      if (cmd === 'left') {
        skipWs();
        let beg = s[i] || '(';
        if (beg === '\\') { const c = readCommand(); beg = c === '{' ? '{' : (c === '.' ? '' : (SYMBOLS[c] || c)); }
        else { i += 1; if (beg === '.') beg = ''; }
        const start = i;
        let depth = 1;
        while (i < s.length && depth > 0) {
          if (s.startsWith('\\left', i) && !/[a-zA-Z]/.test(s[i + 5] || '')) { depth += 1; i += 5; continue; }
          if (s.startsWith('\\right', i) && !/[a-zA-Z]/.test(s[i + 6] || '')) { depth -= 1; if (depth === 0) break; i += 6; continue; }
          i += 1;
        }
        const inner = s.slice(start, i);
        let end = ')';
        if (s.startsWith('\\right', i)) {
          i += 6;
          skipWs();
          end = s[i] || ')';
          if (end === '\\') { const c = readCommand(); end = c === '}' ? '}' : (c === '.' ? '' : (SYMBOLS[c] || c)); }
          else { i += 1; if (end === '.') end = ''; }
        }
        return `<m:d><m:dPr><m:begChr m:val="${xmlEsc(beg)}"/><m:endChr m:val="${xmlEsc(end)}"/></m:dPr><m:e>${parseExpr(inner)}</m:e></m:d>`;
      }
      if (cmd === 'begin') {
        const env = (readBraced() || '').trim();
        const endTag = `\\end{${env}}`;
        const endPos = s.indexOf(endTag, i);
        const rawBody = endPos === -1 ? s.slice(i) : s.slice(i, endPos);
        i = endPos === -1 ? s.length : endPos + endTag.length;
        const rows = rawBody.split(/\\\\/).map((r) => r.trim()).filter(Boolean);
        const mRows = rows.map((row) => {
          const cols = row.split('&').map((c) => c.trim());
          return `<m:mr>${cols.map((c) => `<m:e>${parseExpr(c)}</m:e>`).join('')}</m:mr>`;
        }).join('');
        const matXml = `<m:m>${mRows}</m:m>`;
        if (env === 'pmatrix') return `<m:d><m:dPr><m:begChr m:val="("/><m:endChr m:val=")"/></m:dPr><m:e>${matXml}</m:e></m:d>`;
        if (env === 'bmatrix') return `<m:d><m:dPr><m:begChr m:val="["/><m:endChr m:val="]"/></m:dPr><m:e>${matXml}</m:e></m:d>`;
        if (env === 'vmatrix') return `<m:d><m:dPr><m:begChr m:val="|"/><m:endChr m:val="|"/></m:dPr><m:e>${matXml}</m:e></m:d>`;
        if (env === 'cases') return `<m:d><m:dPr><m:begChr m:val="{"/><m:endChr m:val=""/></m:dPr><m:e>${matXml}</m:e></m:d>`;
        return matXml;
      }
      if (NARY_OPS[cmd]) {
        const chr = NARY_OPS[cmd];
        let sub = null;
        let sup = null;
        while (true) {
          skipWs();
          if (s[i] === '_' && sub === null) { i += 1; sub = readBraced() ?? readSingleArg(); }
          else if (s[i] === '^' && sup === null) { i += 1; sup = readBraced() ?? readSingleArg(); }
          else break;
        }
        if (cmd === 'lim') {
          return sub !== null
            ? `<m:limLow><m:e>${mRun('lim', { upright: true })}</m:e><m:lim>${parseExpr(sub)}</m:lim></m:limLow>`
            : mRun('lim', { upright: true });
        }
        return (
          `<m:nary><m:naryPr><m:chr m:val="${xmlEsc(chr)}"/>` +
          `<m:subHide m:val="${sub !== null ? 0 : 1}"/><m:supHide m:val="${sup !== null ? 0 : 1}"/></m:naryPr>` +
          `<m:sub>${sub !== null ? parseExpr(sub) : ''}</m:sub>` +
          `<m:sup>${sup !== null ? parseExpr(sup) : ''}</m:sup>` +
          '<m:e/></m:nary>'
        );
      }
      if (OPERATORS.has(cmd)) return mRun(cmd, { upright: true });
      if (SYMBOLS[cmd] !== undefined) return mRun(SYMBOLS[cmd]);
      if (cmd === '{' || cmd === '}' || cmd === '%' || cmd === '_') return mRun(cmd);
      return mRun(cmd);
    }
    i += 1;
    if (ch === '-') return mRun('−');
    return mRun(ch);
  };

  const readSingleArg = () => {
    skipWs();
    if (i >= s.length) return '';
    if (s[i] === '{') return readBraced() || '';
    if (s[i] === '\\') {
      const start = i;
      readCommand();
      return s.slice(start, i);
    }
    const ch = s[i];
    i += 1;
    return ch;
  };

  const run = () => {
    let out = '';
    while (i < s.length) {
      skipWs();
      if (i >= s.length) break;
      if (s[i] === '^' || s[i] === '_') {
        // orphan script
        i += 1;
        out += parseExpr(readSingleArg());
        continue;
      }
      const base = readAtom();
      let sub = null;
      let sup = null;
      while (true) {
        skipWs();
        if (s[i] === '_' && sub === null) { i += 1; sub = readBraced() ?? readSingleArg(); }
        else if (s[i] === '^' && sup === null) { i += 1; sup = readBraced() ?? readSingleArg(); }
        else break;
      }
      if (sub !== null && sup !== null) {
        out += `<m:sSubSup><m:e>${base}</m:e><m:sub>${parseExpr(sub)}</m:sub><m:sup>${parseExpr(sup)}</m:sup></m:sSubSup>`;
      } else if (sup !== null) {
        // Handle ^\circ cleanly as degree symbol
        if (/^\\(?:circ|degree)$/.test(sup.trim())) {
          out += `${base}${mRun('°')}`;
        } else {
          out += `<m:sSup><m:e>${base}</m:e><m:sup>${parseExpr(sup)}</m:sup></m:sSup>`;
        }
      } else if (sub !== null) {
        out += `<m:sSub><m:e>${base}</m:e><m:sub>${parseExpr(sub)}</m:sub></m:sSub>`;
      } else {
        out += base;
      }
    }
    return out;
  };

  return run();
}

function parseExpr(latex) {
  return makeParser(latex);
}

/**
 * Convert a LaTeX string to native OpenXML <m:oMath>...</m:oMath>.
 */
function latexToOmml(latex) {
  const inner = parseExpr(String(latex || '').trim());
  return `<m:oMath>${inner || mRun('')}</m:oMath>`;
}

/**
 * Convert a LaTeX string to readable Unicode math (great for Excel cells & previews).
 */
function latexToUnicode(latex) {
  let s = String(latex || '').trim();
  // Replace \frac{a}{b} iteratively for simple/nested cases
  for (let pass = 0; pass < 4; pass += 1) {
    s = s.replace(/\\d?t?frac\{([^{}]+)\}\{([^{}]+)\}/g, (_m, a, b) => {
      const ca = a.trim();
      const cb = b.trim();
      if (ca === '1' && cb === '2') return '½';
      if (ca === '1' && cb === '3') return '⅓';
      if (ca === '2' && cb === '3') return '⅔';
      if (ca === '1' && cb === '4') return '¼';
      if (ca === '3' && cb === '4') return '¾';
      return `(${ca})/(${cb})`;
    });
    s = s.replace(/\\sqrt\[([^\]]+)\]\{([^{}]+)\}/g, (_m, n, x) => `${[...n].map((c) => SUP_MAP[c] || c).join('')}√(${x})`);
    s = s.replace(/\\sqrt\{([^{}]+)\}/g, (_m, x) => `√(${x})`);
  }
  s = s.replace(/\^\\(?:circ|degree)\b/g, '°');
  s = s.replace(/\^\{([^{}]+)\}/g, (_m, p) => [...p].map((c) => SUP_MAP[c] || c).join(''));
  s = s.replace(/\^([0-9+\-ni])/g, (_m, c) => SUP_MAP[c] || `^${c}`);
  s = s.replace(/_\{([^{}]+)\}/g, (_m, p) => [...p].map((c) => SUB_MAP[c] || c).join(''));
  s = s.replace(/_([0-9+\-aeijknx])/g, (_m, c) => SUB_MAP[c] || `_${c}`);
  s = s.replace(/\\(?:text|mathrm|textrm)\{([^{}]+)\}/g, '$1');
  s = s.replace(/\\mathbb\{([A-Z])\}/g, (_m, c) => SYMBOLS[`mathbb${c}`] || c);
  s = s.replace(/\\(?:left|right)/g, '');
  s = s.replace(/\\([a-zA-Z]+)/g, (_m, cmd) => (SYMBOLS[cmd] !== undefined ? SYMBOLS[cmd] : (NARY_OPS[cmd] || cmd)));
  s = s.replace(/[{}]/g, '');
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Split mixed text containing inline `$...$` and display `$$...$$` math into segments:
 *   [{ kind: 'text'|'math'|'display_math', value: string }]
 */
function splitMathSegments(text) {
  const s = String(text ?? '');
  const out = [];
  const re = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push({ kind: 'text', value: s.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ kind: 'display_math', value: m[1].trim() });
    else out.push({ kind: 'math', value: m[2].trim() });
    last = re.lastIndex;
  }
  if (last < s.length) out.push({ kind: 'text', value: s.slice(last) });
  return out;
}

/**
 * Replace any `$...$` / `$$...$$` in a string with Unicode math (for Excel text cells).
 */
function renderUnicodeMathInText(text) {
  const segs = splitMathSegments(text);
  return segs.map((seg) => (seg.kind === 'text' ? seg.value : latexToUnicode(seg.value))).join('');
}

module.exports = {
  latexToOmml,
  latexToUnicode,
  splitMathSegments,
  renderUnicodeMathInText,
};
