'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { workspace } = require('../platform/workspace');

const COMPONENTS_RELEASE_TAG = 'components-v1';
const BASE_DOWNLOAD_URL = `https://github.com/uznplay/REV/releases/download/${COMPONENTS_RELEASE_TAG}`;

const COMPONENTS_CATALOG = [
  {
    id: 'dnspy',
    label: 'dnSpy + MCP',
    dir: 'dnspy',
    assetName: 'dnspy.zip',
    url: `${BASE_DOWNLOAD_URL}/dnspy.zip`,
  },
  {
    id: 'ghidra',
    label: 'Ghidra 12.2',
    dir: 'ghidra',
    assetName: 'ghidra.zip',
    url: `${BASE_DOWNLOAD_URL}/ghidra.zip`,
  },
  {
    id: 'rea',
    label: 'REA',
    dir: 'rea',
    assetName: 'rea.zip',
    url: `${BASE_DOWNLOAD_URL}/rea.zip`,
  },
  {
    id: 'omniroute',
    label: 'OmniRoute',
    dir: 'omniroute',
    assetName: 'omniroute.zip',
    url: `${BASE_DOWNLOAD_URL}/omniroute.zip`,
  },
  {
    id: 'x64dbg',
    label: 'x64dbg',
    dir: 'x64dbg',
    assetName: 'x64dbg.zip',
    url: `${BASE_DOWNLOAD_URL}/x64dbg.zip`,
  },
  {
    id: 'cheat-engine',
    label: 'Cheat Engine',
    dir: 'cheat-engine',
    assetName: 'cheat-engine.zip',
    url: `${BASE_DOWNLOAD_URL}/cheat-engine.zip`,
  },
  {
    id: 'muse-studio',
    label: 'Muse Studio (AI Media)',
    dir: 'muse-studio',
    assetName: 'muse-studio.zip',
    url: `${BASE_DOWNLOAD_URL}/muse-studio.zip`,
    optional: true,
    uiRoute: '/muse',
  },
  {
    id: 'ngrok',
    label: 'ngrok Tunnel',
    dir: 'ngrok',
    assetName: 'ngrok-v3-stable-windows-amd64.zip',
    url: 'https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-windows-amd64.zip',
    optional: true,
  },
];

const installState = {
  active: false,
  currentId: '',
  currentLabel: '',
  phase: 'idle', // idle | downloading | extracting | done | error
  downloadedMB: 0,
  totalMB: 0,
  percent: 0,
  speedMBps: 0,
  queueIndex: 0,
  queueTotal: 0,
  error: null,
};

function resolveNgrokBin() {
  const exeName = process.platform === 'win32' ? 'ngrok.exe' : 'ngrok';
  const localApp = process.env.LOCALAPPDATA || '';
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = [
    path.join(workspace.paths.componentsDir, 'ngrok', exeName),
    ...(process.platform === 'win32'
      ? [
          path.join(localApp, 'Microsoft', 'WinGet', 'Packages', 'Ngrok.Ngrok_Microsoft.Winget.Source_8wekyb3d8bbwe', 'ngrok.exe'),
          path.join(localApp, 'Microsoft', 'WinGet', 'Links', 'ngrok.exe'),
          path.join(localApp, 'ngrok', 'ngrok.exe'),
          'C:\\ProgramData\\chocolatey\\bin\\ngrok.exe',
          path.join(home, 'scoop', 'shims', 'ngrok.exe'),
        ]
      : []),
    ...pathDirs.map((d) => path.join(d, exeName)),
    path.join(workspace.paths.root, 'REV', 'tools', exeName),
    path.join(workspace.paths.root, 'tools', exeName),
  ];
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch {}
  }
  return null;
}

function isComponentInstalled(dirName) {
  try {
    const target = path.join(workspace.paths.componentsDir, dirName);
    if (dirName === 'ngrok') {
      const exeName = process.platform === 'win32' ? 'ngrok.exe' : 'ngrok';
      return fs.existsSync(path.join(target, exeName));
    }
    if (fs.existsSync(target) && fs.readdirSync(target).length > 0) return true;
    if (dirName === 'cheat-engine') {
      const { findCeDir, createCeInstallContext } = require('../rev/ce-install');
      if (findCeDir(createCeInstallContext(), {}, true)) return true;
    }
    if (dirName === 'x64dbg') {
      const snap = path.join(workspace.paths.root, 'need adding', 'snapshot_2026-05-27_12-11', 'release', 'x96dbg.exe');
      if (fs.existsSync(snap) || fs.existsSync('C:\\x64dbg\\x96dbg.exe') || fs.existsSync('C:\\Program Files\\x64dbg\\x96dbg.exe')) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function getComponentVersion(dirName) {
  try {
    const manifestPath = path.join(workspace.paths.componentsDir, dirName, 'component.json');
    if (!fs.existsSync(manifestPath)) return null;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return manifest?.version ? String(manifest.version) : null;
  } catch {
    return null;
  }
}

function getComponentsStatus() {
  const items = COMPONENTS_CATALOG.map((c) => ({
    id: c.id,
    label: c.label,
    dir: c.dir,
    installed: isComponentInstalled(c.dir),
    version: getComponentVersion(c.dir),
  }));
  return {
    ok: true,
    componentsDir: workspace.paths.componentsDir,
    items,
    missingCount: items.filter((i) => !i.installed).length,
    installState: { ...installState },
  };
}

function extractArchive(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  return new Promise((resolve, reject) => {
    // Windows 10/11 built-in tar.exe extracts .zip much faster than PowerShell Expand-Archive
    execFile('tar.exe', ['-xf', zipPath, '-C', destDir], { windowsHide: true, timeout: 600000 }, (err) => {
      if (!err) return resolve();
      execFile(
        'powershell',
        ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${destDir}' -Force`],
        { windowsHide: true, timeout: 600000 },
        (psErr) => {
          if (psErr) return reject(psErr);
          resolve();
        }
      );
    });
  });
}

async function installOneComponent(comp) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `rev-comp-${comp.id}-`));
  const zipPath = path.join(tmpDir, comp.assetName);
  const destDir = path.join(workspace.paths.componentsDir, comp.dir);

  Object.assign(installState, {
    currentId: comp.id,
    currentLabel: comp.label,
    phase: 'downloading',
    downloadedMB: 0,
    totalMB: 0,
    percent: 0,
    speedMBps: 0,
    error: null,
  });

  const startedAt = Date.now();
  const downloadWithCurl = () =>
    new Promise((resolve, reject) => {
      execFile(
        'curl.exe',
        ['-fL', '--retry', '2', '--connect-timeout', '15', '-A', 'REV-Browser/ComponentInstaller', '-o', zipPath, comp.url],
        { windowsHide: true, timeout: 300000 },
        (err, _stdout, stderr) => {
          if (err) return reject(new Error(String(stderr || err.message || 'curl failed').trim()));
          if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size === 0) {
            return reject(new Error('Tệp tải về rỗng.'));
          }
          resolve();
        }
      );
    });

  const ws = fs.createWriteStream(zipPath);
  try {
    let usedCurl = false;
    try {
      const res = await fetch(comp.url, {
        headers: { 'User-Agent': 'REV-Browser/ComponentInstaller' },
      });
      if (!res.ok) {
        throw new Error(`Không tải được ${comp.label} (HTTP ${res.status}). Hãy đảm bảo Release "${COMPONENTS_RELEASE_TAG}" đã upload ${comp.assetName}.`);
      }
      const totalBytes = Number(res.headers.get('content-length') || 0);
      installState.totalMB = totalBytes > 0 ? Number((totalBytes / 1048576).toFixed(1)) : 0;

      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        let downloadedBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) {
            ws.write(Buffer.from(value));
            downloadedBytes += value.byteLength;
            installState.downloadedMB = Number((downloadedBytes / 1048576).toFixed(1));
            const elapsed = Math.max(0.2, (Date.now() - startedAt) / 1000);
            installState.speedMBps = Number((downloadedBytes / 1048576 / elapsed).toFixed(1));
            installState.percent = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
          }
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        ws.write(buf);
        installState.downloadedMB = Number((buf.length / 1048576).toFixed(1));
        installState.totalMB = installState.downloadedMB;
        installState.percent = 100;
      }

      await new Promise((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        ws.end();
      });
    } catch (fetchErr) {
      try { ws.destroy(); } catch {}
      // Fallback to OS curl.exe when Electron/Node fetch() fails due to TLS/IPv6/proxy quirks
      if (process.platform === 'win32' && !/HTTP \d{3}/.test(String(fetchErr?.message || ''))) {
        usedCurl = true;
        await downloadWithCurl();
        const sz = fs.statSync(zipPath).size;
        installState.downloadedMB = Number((sz / 1048576).toFixed(1));
        installState.totalMB = installState.downloadedMB;
      } else {
        throw fetchErr;
      }
    }

    installState.phase = 'extracting';
    installState.percent = 100;
    await extractArchive(zipPath, destDir);
  } finally {
    try { ws.destroy(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function startInstallComponents(targetId = 'all') {
  if (installState.active) {
    return { ok: true, alreadyRunning: true, installState: { ...installState } };
  }
  const targets =
    targetId === 'all'
      ? COMPONENTS_CATALOG.filter((c) => !isComponentInstalled(c.dir))
      : COMPONENTS_CATALOG.filter((c) => c.id === targetId);

  if (targets.length === 0) {
    return { ok: true, nothingToInstall: true, message: 'Tất cả components đã có sẵn.' };
  }

  installState.active = true;
  installState.error = null;
  installState.queueTotal = targets.length;
  installState.queueIndex = 0;

  (async () => {
    try {
      for (let i = 0; i < targets.length; i++) {
        installState.queueIndex = i + 1;
        await installOneComponent(targets[i]);
      }
      installState.phase = 'done';
      installState.active = false;
    } catch (err) {
      installState.phase = 'error';
      installState.error = err?.message || String(err);
      installState.active = false;
    }
  })();

  return { ok: true, started: true, count: targets.length };
}

let _onMuseUpdated = null;
function setOnMuseUpdated(fn) {
  _onMuseUpdated = typeof fn === 'function' ? fn : null;
}

async function fetchRemoteMuseMeta(comp) {
  // 1) Try GitHub Releases API with cache-busting
  try {
    const relRes = await fetch(
      `https://api.github.com/repos/uznplay/REV/releases/tags/${COMPONENTS_RELEASE_TAG}?t=${Date.now()}`,
      {
        cache: 'no-store',
        headers: {
          'User-Agent': 'REV-Browser/ComponentUpdater',
          Accept: 'application/vnd.github+json',
          'Cache-Control': 'no-cache',
          Pragma: 'no-cache',
        },
      }
    );
    if (relRes.ok) {
      const rel = await relRes.json();
      const asset = (rel.assets || []).find((a) => a.name === comp.assetName);
      if (asset) {
        return {
          updated_at: asset.updated_at || '',
          size: Number(asset.size || 0),
          source: 'github-api',
        };
      }
    } else {
      console.warn(`[component-manager] GitHub API HTTP ${relRes.status}, falling back to HEAD check.`);
    }
  } catch (err) {
    console.warn('[component-manager] GitHub API check failed, falling back to HEAD:', err?.message || err);
  }

  // 2) Fallback: direct HEAD on release asset URL (no 60 req/hr API rate limit!)
  try {
    const headRes = await fetch(`${comp.url}?t=${Date.now()}`, {
      method: 'HEAD',
      redirect: 'follow',
      cache: 'no-store',
      headers: {
        'User-Agent': 'REV-Browser/ComponentUpdater',
        'Cache-Control': 'no-cache',
      },
    });
    if (headRes.ok) {
      const len = Number(headRes.headers.get('content-length') || 0);
      const lastMod = headRes.headers.get('last-modified') || '';
      const etag = headRes.headers.get('etag') || '';
      if (len > 0 || lastMod || etag) {
        return {
          updated_at: lastMod || etag || '',
          size: len,
          etag,
          source: 'head-fallback',
        };
      }
    }
  } catch {}
  return null;
}

async function syncMuseStudioIfNeeded({ force = false } = {}) {
  try {
    const { app } = require('electron');
    // Only auto-sync external ~/.rev2/components/muse-studio in packaged builds so dev repo isn't overwritten
    if (!force && (!app || !app.isPackaged)) return { ok: true, skipped: 'dev' };
    const comp = COMPONENTS_CATALOG.find((c) => c.id === 'muse-studio');
    if (!comp) return { ok: false };
    const destDir = path.join(workspace.paths.componentsDir, comp.dir);
    if (!fs.existsSync(destDir)) return { ok: true, skipped: 'not_installed' };
    const metaFile = path.join(destDir, '.release_meta.json');
    let curMeta = {};
    try { curMeta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch {}
    const remote = await fetchRemoteMuseMeta(comp);
    if (!remote) return { ok: false, error: 'Cannot reach GitHub release metadata' };

    const sameSize = remote.size > 0 && Number(curMeta.size || 0) === remote.size;
    const sameStamp = remote.updated_at && (curMeta.updated_at === remote.updated_at || curMeta.etag === remote.updated_at);
    if (!force && sameSize && (sameStamp || remote.source === 'head-fallback')) {
      return { ok: true, upToDate: true, version: getComponentVersion(comp.dir) };
    }

    await installOneComponent(comp);
    fs.writeFileSync(
      metaFile,
      JSON.stringify(
        {
          updated_at: remote.updated_at || curMeta.updated_at || '',
          size: remote.size || curMeta.size || 0,
          etag: remote.etag || '',
          version: getComponentVersion(comp.dir) || '',
          synced_at: new Date().toISOString(),
          source: remote.source,
        },
        null,
        2
      )
    );
    const newVersion = getComponentVersion(comp.dir);
    console.log(`[component-manager] Muse Studio synced -> v${newVersion || '?'} (${remote.source})`);
    if (_onMuseUpdated) {
      try { _onMuseUpdated({ destDir, version: newVersion }); } catch {}
    }
    return { ok: true, updated: true, version: newVersion };
  } catch (err) {
    console.warn('[component-manager] syncMuseStudioIfNeeded failed:', err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}

async function uninstallComponent(id) {
  const targetId = String(id || '').trim();
  const comp = COMPONENTS_CATALOG.find((c) => c.id === targetId);
  if (!comp) {
    return { ok: false, error: `Không tìm thấy component "${targetId}".` };
  }
  if (installState.active && installState.currentId === comp.id) {
    return { ok: false, error: `Đang cài đặt ${comp.label}, vui lòng chờ hoàn tất trước khi gỡ.` };
  }
  // Safely stop running ngrok tunnel before deleting its binary
  if (comp.id === 'ngrok' && process.platform === 'win32') {
    await new Promise((resolve) => {
      execFile('taskkill', ['/IM', 'ngrok.exe', '/F'], { windowsHide: true }, () => resolve());
    });
    await new Promise((r) => setTimeout(r, 300));
  }
  const destDir = path.join(workspace.paths.componentsDir, comp.dir);
  const existed = fs.existsSync(destDir);
  if (existed) {
    fs.rmSync(destDir, { recursive: true, force: true });
  }
  return {
    ok: true,
    id: comp.id,
    label: comp.label,
    removedDir: destDir,
    existed,
  };
}

const _autoSyncTimer = setTimeout(() => { syncMuseStudioIfNeeded().catch(() => {}); }, 1500);
if (_autoSyncTimer.unref) _autoSyncTimer.unref();

module.exports = {
  COMPONENTS_RELEASE_TAG,
  COMPONENTS_CATALOG,
  getComponentsStatus,
  startInstallComponents,
  uninstallComponent,
  resolveNgrokBin,
  syncMuseStudioIfNeeded,
  setOnMuseUpdated,
};
