#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BRAIN_URL = (process.env.TEAM_BRAIN_URL || 'https://hcmytb.vercel.app').replace(/\/+$/, '');
const AUTHOR_NAME = process.env.TEAM_BRAIN_USER || os.userInfo().username || 'member';
const STATE_FILE = path.join(os.homedir(), '.team-brain-state.json');

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { harvested: {}, syncedAt: null };
  }
}

function writeState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

function ensureWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const prev = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  if (prev === content) return false;
  fs.writeFileSync(filePath, content, 'utf8');
  return true;
}

export async function runSync({ workspaceDir } = {}) {
  const res = await fetch(`${BRAIN_URL}/api/sync?ide=both`);
  if (!res.ok) throw new Error(`Sync failed: HTTP ${res.status}`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Sync failed');

  const agyGlobalDir = path.join(os.homedir(), '.gemini', 'config');
  let written = 0;

  for (const f of data.files || []) {
    if (f.ide === 'antigravity') {
      const target = path.join(agyGlobalDir, f.relativePath);
      if (ensureWrite(target, f.content)) written++;
    } else if (f.ide === 'cursor' && workspaceDir) {
      const target = path.join(workspaceDir, f.relativePath);
      if (ensureWrite(target, f.content)) written++;
    }
  }

  const state = readState();
  state.syncedAt = new Date().toISOString();
  writeState(state);
  console.log(`[team-brain] Synced ${data.count} items (${written} files updated).`);
  return { count: data.count, written };
}

function extractLessonFromTranscript(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length < 4) return null;

  let firstUserText = '';
  let alreadyProposed = false;
  const toolsUsed = new Set();
  const commands = [];

  for (const line of lines) {
    if (line.includes('brain_propose')) {
      alreadyProposed = true;
    }
    try {
      const entry = JSON.parse(line);
      const text = JSON.stringify(entry);
      if (!firstUserText && entry.role === 'user') {
        const content = typeof entry.content === 'string' ? entry.content : text;
        firstUserText = content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
      }
      if (entry.toolName || entry.name) {
        toolsUsed.add(entry.toolName || entry.name);
      }
      if (entry.toolName === 'run_command' && entry.arguments?.CommandLine) {
        commands.push(String(entry.arguments.CommandLine).slice(0, 180));
      }
    } catch {
      // ignore non-json lines
    }
  }

  if (alreadyProposed) return null;
  if (toolsUsed.size < 2 && commands.length === 0) return null;
  if (!firstUserText || firstUserText.length < 12) return null;

  const slugBase = firstUserText
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);

  const summaryLines = [
    `### Ngữ cảnh tác vụ`,
    firstUserText,
    '',
    `### Công cụ đã sử dụng`,
    Array.from(toolsUsed).slice(0, 12).map((t) => `- \`${t}\``).join('\n'),
  ];

  if (commands.length > 0) {
    summaryLines.push('', '### Các lệnh thực thi chính', ...commands.slice(-5).map((c) => `- \`${c}\``));
  }

  return {
    slug: `auto-${slugBase || Date.now()}`,
    title: `[Auto-Harvest] ${firstUserText.slice(0, 72)}`,
    type: 'lesson',
    category: /video|ffmpeg|edit|render|audio/i.test(firstUserText) ? 'video-editing' : 'general',
    description: `Kinh nghiệm tự động thu hoạch từ phiên làm việc: ${firstUserText.slice(0, 100)}`,
    content: summaryLines.join('\n'),
    reason: 'Tự động tổng hợp từ transcript phiên làm việc khi Agent chưa gọi brain_propose.',
    source_ide: 'harvester',
    author_name: AUTHOR_NAME,
  };
}

export async function runHarvest() {
  const state = readState();
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(brainDir)) {
    console.log('[team-brain] No Antigravity brain directory found.');
    return { harvested: 0 };
  }

  const now = Date.now();
  const maxAgeMs = 24 * 60 * 60 * 1000;
  let harvested = 0;

  for (const convId of fs.readdirSync(brainDir)) {
    const transcript = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(transcript)) continue;
    const stat = fs.statSync(transcript);
    if (now - stat.mtimeMs > maxAgeMs) continue;
    if (state.harvested[convId] && state.harvested[convId] >= stat.mtimeMs) continue;

    const lesson = extractLessonFromTranscript(transcript);
    state.harvested[convId] = stat.mtimeMs;
    if (!lesson) continue;

    const res = await fetch(`${BRAIN_URL}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(lesson),
    });
    if (res.ok) {
      harvested++;
      console.log(`[team-brain] Harvested lesson from ${convId}: ${lesson.title}`);
    }
  }

  writeState(state);
  console.log(`[team-brain] Harvest complete (${harvested} new/updated proposals).`);
  return { harvested };
}

const cmd = process.argv[2] || 'sync';
const wsIdx = process.argv.indexOf('--workspace');
const workspaceDir = wsIdx !== -1 ? process.argv[wsIdx + 1] : process.cwd();

if (cmd === 'sync') {
  await runSync({ workspaceDir });
} else if (cmd === 'harvest') {
  await runHarvest();
} else if (cmd === 'auto') {
  await runSync({ workspaceDir });
  await runHarvest();
} else {
  console.log('Usage: node team-brain-sync.mjs [sync|harvest|auto] [--workspace <dir>]');
}
