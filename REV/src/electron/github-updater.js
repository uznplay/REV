'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { workspace } = require('../platform/workspace');

const REPO_OWNER = 'uznplay';
const REPO_NAME = 'REV';
const RELEASES_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
const COMMITS_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/commits/main`;
const REPO_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}`;

function getCurrentVersion() {
  try {
    const pkgPath = path.join(workspace.appDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return String(pkg.version || '2.0.0');
  } catch {
    return '2.0.0';
  }
}

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

async function checkForUpdates() {
  const currentVersion = getCurrentVersion();
  const headers = {
    'User-Agent': `REV-Browser/${currentVersion}`,
    Accept: 'application/vnd.github+json',
  };

  // 1. Check latest GitHub Release (with .exe installer asset)
  try {
    const res = await fetch(RELEASES_API, { headers });
    if (res.ok) {
      const rel = await res.json();
      const latestTag = String(rel.tag_name || '').trim();
      const latestVersion = latestTag.replace(/^v/i, '');
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const exeAsset = assets.find((a) => String(a.name || '').toLowerCase().endsWith('.exe'));
      const updateAvailable = latestVersion ? compareSemver(latestVersion, currentVersion) > 0 : false;
      const isAsar = __dirname.includes('app.asar');
      const zipUrl = latestTag
        ? `https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/tags/${latestTag}.zip`
        : `https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/heads/main.zip`;
      return {
        ok: true,
        repoUrl: REPO_URL,
        currentVersion,
        latestVersion: latestVersion || currentVersion,
        latestTag,
        updateAvailable,
        supportsQuickUpdate: !isAsar,
        isGitRepo: fs.existsSync(path.join(workspace.paths.root, '.git')),
        zipUrl,
        releaseUrl: rel.html_url || `${REPO_URL}/releases`,
        installerName: exeAsset ? exeAsset.name : '',
        installerUrl: exeAsset ? exeAsset.browser_download_url : '',
        installerSizeMB: exeAsset ? Number((exeAsset.size / (1024 * 1024)).toFixed(1)) : 0,
        publishedAt: rel.published_at || '',
        notes: String(rel.body || '').slice(0, 600),
      };
    }
  } catch {
    /* fallback to commit check */
  }

  // 2. Fallback: check latest commit on main branch
  try {
    const res = await fetch(COMMITS_API, { headers });
    if (res.ok) {
      const c = await res.json();
      return {
        ok: true,
        repoUrl: REPO_URL,
        currentVersion,
        latestVersion: currentVersion,
        latestTag: c?.sha ? c.sha.slice(0, 7) : '',
        updateAvailable: false,
        releaseUrl: c?.html_url || REPO_URL,
        installerName: '',
        installerUrl: '',
        installerSizeMB: 0,
        publishedAt: c?.commit?.committer?.date || '',
        notes: String(c?.commit?.message || '').slice(0, 300),
      };
    }
  } catch (err) {
    return {
      ok: false,
      repoUrl: REPO_URL,
      currentVersion,
      error: err?.message || 'Không kết nối được GitHub.',
    };
  }

  return {
    ok: true,
    repoUrl: REPO_URL,
    currentVersion,
    latestVersion: currentVersion,
    latestTag: '',
    updateAvailable: false,
    releaseUrl: `${REPO_URL}/releases`,
    installerName: '',
    installerUrl: '',
    installerSizeMB: 0,
    publishedAt: '',
    notes: 'Chưa có bản Release nào trên GitHub.',
  };
}

async function downloadAndLaunchUpdate(installerUrl, fileName) {
  if (!installerUrl || !String(installerUrl).startsWith('https://')) {
    throw new Error('Không có link tải bản cập nhật hợp lệ.');
  }
  const safeName = path.basename(String(fileName || 'REV-Setup-latest.exe')).replace(/[^a-zA-Z0-9._-]/g, '_');
  const targetDir = path.join(os.homedir(), 'Downloads');
  fs.mkdirSync(targetDir, { recursive: true });
  const targetPath = path.join(targetDir, safeName);

  const res = await fetch(installerUrl, {
    headers: { 'User-Agent': `REV-Browser/${getCurrentVersion()}` },
  });
  if (!res.ok) throw new Error(`Tải bản cập nhật thất bại (HTTP ${res.status}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(targetPath, buf);

  const child = spawn(targetPath, [], { detached: true, stdio: 'ignore' });
  child.unref();
  return { ok: true, savedPath: targetPath, bytes: buf.length, launched: true };
}

/**
 * Lightweight code-only update (without downloading the full .exe installer).
 * Uses `git pull --ff-only` when the working tree is clean, otherwise downloads the small GitHub source zip
 * and overwrites only app code folders (preserving user-data, chrome-profile, and node_modules).
 */
async function applyLightweightUpdate({ latestTag = '', zipUrl = '' } = {}) {
  const { execFileSync } = require('child_process');
  const root = workspace.paths.root;
  const appDir = workspace.appDir;
  if (__dirname.includes('app.asar')) {
    throw new Error('Bản đóng gói .exe không hỗ trợ vá nóng trực tiếp; hãy dùng bộ cài .exe.');
  }

  if (fs.existsSync(path.join(root, '.git'))) {
    try {
      const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
      if (!dirty) {
        const out = execFileSync('git', ['pull', '--ff-only', 'origin', 'main'], {
          cwd: root,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 60000,
        });
        return { ok: true, method: 'git-pull', output: out.trim() };
      }
    } catch {
      /* fallback to lightweight zip overlay */
    }
  }

  const targetZipUrl =
    zipUrl ||
    (latestTag
      ? `https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/tags/${latestTag}.zip`
      : `https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/heads/main.zip`);
  const res = await fetch(targetZipUrl, {
    headers: { 'User-Agent': `REV-Browser/${getCurrentVersion()}` },
  });
  if (!res.ok) throw new Error(`Tải gói cập nhật code thất bại (HTTP ${res.status}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-quick-update-'));
  const zipPath = path.join(tmpDir, 'update.zip');
  const extractDir = path.join(tmpDir, 'extract');
  fs.writeFileSync(zipPath, buf);

  try {
    execFileSync(
      'powershell',
      ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${extractDir}' -Force`],
      { windowsHide: true, timeout: 60000 }
    );
    const entries = fs.readdirSync(extractDir);
    const innerRoot = entries.length === 1 ? path.join(extractDir, entries[0]) : extractDir;
    const srcAppDir = fs.existsSync(path.join(innerRoot, 'REV', 'package.json')) ? path.join(innerRoot, 'REV') : innerRoot;
    const syncTargets = ['src', 'skills', 'scripts', 'extensions', 'package.json'];
    for (const rel of syncTargets) {
      const from = path.join(srcAppDir, rel);
      const to = path.join(appDir, rel);
      if (fs.existsSync(from)) {
        fs.cpSync(from, to, { recursive: true, force: true });
      }
    }
    return { ok: true, method: 'zip-patch', bytes: buf.length };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Dynamic code update (for running from source via git pull).
 */
function gitPullUpdate() {
  const root = workspace.paths.root;
  if (!fs.existsSync(path.join(root, '.git'))) {
    return { ok: false, error: 'Bản cài đặt này không phải git repo — hãy dùng nút Tải bản cài đặt mới (.exe).' };
  }
  const { execFileSync } = require('child_process');
  const out = execFileSync('git', ['pull', '--ff-only'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return { ok: true, output: out.trim() };
}

module.exports = {
  REPO_URL,
  getCurrentVersion,
  checkForUpdates,
  downloadAndLaunchUpdate,
  applyLightweightUpdate,
  gitPullUpdate,
};
