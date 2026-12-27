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

function isComponentInstalled(dirName) {
  try {
    const target = path.join(workspace.paths.componentsDir, dirName);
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

function getComponentsStatus() {
  const items = COMPONENTS_CATALOG.map((c) => ({
    id: c.id,
    label: c.label,
    dir: c.dir,
    installed: isComponentInstalled(c.dir),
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
  const ws = fs.createWriteStream(zipPath);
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

async function syncMuseStudioIfNeeded() {
  try {
    const { app } = require('electron');
    // Only auto-sync external ~/.rev2/components/muse-studio in packaged builds so dev repo isn't overwritten
    if (!app || !app.isPackaged) return { ok: true, skipped: 'dev' };
    const comp = COMPONENTS_CATALOG.find((c) => c.id === 'muse-studio');
    if (!comp) return { ok: false };
    const destDir = path.join(workspace.paths.componentsDir, comp.dir);
    if (!fs.existsSync(destDir)) return { ok: true, skipped: 'not_installed' };
    const metaFile = path.join(destDir, '.release_meta.json');
    let curMeta = {};
    try { curMeta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch {}
    const relRes = await fetch(`https://api.github.com/repos/uznplay/REV/releases/tags/${COMPONENTS_RELEASE_TAG}`, {
      headers: { 'User-Agent': 'REV-Browser/ComponentUpdater', Accept: 'application/vnd.github+json' },
    });
    if (!relRes.ok) return { ok: false };
    const rel = await relRes.json();
    const asset = (rel.assets || []).find((a) => a.name === comp.assetName);
    if (!asset) return { ok: false };
    if (curMeta.updated_at === asset.updated_at && curMeta.size === asset.size) {
      return { ok: true, upToDate: true };
    }
    await installOneComponent(comp);
    fs.writeFileSync(metaFile, JSON.stringify({ updated_at: asset.updated_at, size: asset.size, synced_at: new Date().toISOString() }, null, 2));
    return { ok: true, updated: true };
  } catch (err) {
    console.warn('[component-manager] syncMuseStudioIfNeeded failed:', err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}

const _autoSyncTimer = setTimeout(() => { syncMuseStudioIfNeeded().catch(() => {}); }, 3500);
if (_autoSyncTimer.unref) _autoSyncTimer.unref();

module.exports = {
  COMPONENTS_RELEASE_TAG,
  COMPONENTS_CATALOG,
  getComponentsStatus,
  startInstallComponents,
  syncMuseStudioIfNeeded,
};
