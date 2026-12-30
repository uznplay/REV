'use strict';

/**
 * Zero-API-key media & vector asset discovery MCP tools for REV 2.
 * Enables agents to search & download crisp full-color SVGs (Iconify: Noto/Fluent/Twemoji/OpenMoji),
 * free illustrations/photos (Wikimedia Commons), and save local assets for PowerPoint/Word animations.
 */

const fs = require('fs');
const path = require('path');

function asText(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

async function fetchJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'REV2-MCP/2.0 (media-asset-tools)' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function downloadToFile(url, outPath, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'REV2-MCP/2.0 (media-asset-tools)' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new Error('Downloaded file is empty');
    const abs = path.resolve(outPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
    return { ok: true, path: abs, bytes: buf.length, contentType: res.headers.get('content-type') || '' };
  } finally {
    clearTimeout(timer);
  }
}

async function searchSvgAssets(query, { limit = 12, colorOnly = false } = {}) {
  const q = String(query || '').trim();
  if (!q) throw new Error('query is required');
  const max = Math.max(1, Math.min(40, Number(limit) || 12));
  const prefixParam = colorOnly ? '&prefixes=noto,fluent-emoji-flat,twemoji,openmoji,flat-color-icons,emojione' : '';
  const url = `https://api.iconify.design/search?query=${encodeURIComponent(q)}&limit=${max}${prefixParam}`;
  const data = await fetchJson(url);
  const icons = Array.isArray(data?.icons) ? data.icons : [];
  return {
    ok: true,
    query: q,
    total: data?.total ?? icons.length,
    results: icons.map((id) => {
      const [prefix, name] = String(id).split(':');
      return {
        id,
        prefix,
        name,
        svgUrl: `https://api.iconify.design/${prefix}/${name}.svg?width=512&height=512`,
      };
    }),
  };
}

async function downloadSvgAsset(iconIdOrUrl, outPath, { size = 512, color = '' } = {}) {
  const input = String(iconIdOrUrl || '').trim();
  if (!input) throw new Error('iconIdOrUrl is required');
  let url = input;
  if (!/^https?:\/\//i.test(input)) {
    const parts = input.split(':');
    if (parts.length !== 2) throw new Error('Expected Iconify id like "noto:rabbit" or full https:// URL');
    const qs = new URLSearchParams({ width: String(size), height: String(size) });
    if (color) qs.set('color', color);
    url = `https://api.iconify.design/${parts[0]}/${parts[1]}.svg?${qs.toString()}`;
  }
  const info = await downloadToFile(url, outPath);
  return { ...info, sourceUrl: url };
}

async function searchWikimediaImages(query, { limit = 10, fileType = '' } = {}) {
  const q = String(query || '').trim();
  if (!q) throw new Error('query is required');
  const max = Math.max(1, Math.min(25, Number(limit) || 10));
  const typeFilter = fileType ? ` filetype:${fileType}` : '';
  const url =
    'https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6' +
    `&gsrlimit=${max}&gsrsearch=${encodeURIComponent(q + typeFilter)}` +
    '&prop=imageinfo&iiprop=url|mime|size&format=json&origin=*';
  const data = await fetchJson(url);
  const pages = Object.values(data?.query?.pages || {});
  const results = pages.map((pg) => {
    const ii = (pg.imageinfo && pg.imageinfo[0]) || {};
    return {
      title: pg.title,
      url: ii.url || '',
      mime: ii.mime || '',
      width: ii.width || 0,
      height: ii.height || 0,
      sizeBytes: ii.size || 0,
    };
  }).filter((r) => r.url);
  return { ok: true, query: q, count: results.length, results };
}

function registerMediaAssetTools(server, { z }) {
  server.tool(
    'asset_search_svg',
    'Search 200,000+ free scalable SVG vectors & full-color illustrations via Iconify (no API key). Set colorOnly=true to prefer rich full-color Noto/Fluent/Twemoji/OpenMoji sprites ideal for PowerPoint animation!',
    {
      query: z.string().describe('Search keyword in English, e.g. "rabbit", "carrot", "tree", "sun", "ship", "castle"'),
      limit: z.number().optional().describe('Max results (default 12, max 40)'),
      colorOnly: z.boolean().optional().describe('Prefer full-color illustrated vector sets (default false)'),
    },
    async ({ query, limit, colorOnly }) => asText(await searchSvgAssets(query, { limit, colorOnly }))
  );

  server.tool(
    'asset_download_svg',
    'Download a clean SVG vector from Iconify (e.g. "noto:rabbit") or any HTTPS URL directly to disk for embedding in PowerPoint/Word.',
    {
      iconIdOrUrl: z.string().describe('Iconify ID (e.g. "noto:rabbit") or direct HTTPS SVG URL'),
      outPath: z.string().describe('Absolute local output path (ending in .svg)'),
      size: z.number().optional().describe('Target width/height in px (default 512)'),
      color: z.string().optional().describe('Optional tint hex for monochrome icons'),
    },
    async ({ iconIdOrUrl, outPath, size, color }) => asText(await downloadSvgAsset(iconIdOrUrl, outPath, { size, color }))
  );

  server.tool(
    'asset_search_image',
    'Search free, watermark-free photos, paintings, PNG cutouts, and SVG illustrations on Wikimedia Commons (no API key).',
    {
      query: z.string().describe('Search query (e.g. "Bach Dang river", "wooden ship", "watercolor forest")'),
      limit: z.number().optional().describe('Max results (default 10)'),
      fileType: z.string().optional().describe('Optional filter: "svg", "png", "bitmap"'),
    },
    async ({ query, limit, fileType }) => asText(await searchWikimediaImages(query, { limit, fileType }))
  );

  server.tool(
    'asset_download_file',
    'Download any discovered HTTPS media asset (.svg, .png, .jpg, .wav, .mp3, .glb) to a local folder.',
    {
      url: z.string().describe('Direct HTTPS URL to download'),
      outPath: z.string().describe('Absolute local output file path'),
    },
    async ({ url, outPath }) => asText(await downloadToFile(url, outPath))
  );
}

module.exports = {
  registerMediaAssetTools,
  searchSvgAssets,
  downloadSvgAsset,
  searchWikimediaImages,
  downloadToFile,
};
