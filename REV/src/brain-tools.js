const fs = require('fs');
const os = require('os');
const path = require('path');
const { z } = require('zod');

const HCMYTB_URL = (process.env.TEAM_BRAIN_URL || process.env.HCMYTB_URL || 'https://hcmytb.vercel.app').replace(/\/+$/, '');

async function callBrainMcp(toolName, args = {}) {
  const res = await fetch(`${HCMYTB_URL}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  if (!res.ok) throw new Error(`HCMYTB HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || 'HCMYTB MCP error');
  const text = data.result?.content?.[0]?.text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function syncBrainToLocal({ ide = 'both', workspaceDir } = {}) {
  const res = await fetch(`${HCMYTB_URL}/api/sync?ide=${encodeURIComponent(ide)}`);
  if (!res.ok) throw new Error(`HCMYTB sync HTTP ${res.status}`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'HCMYTB sync failed');

  const agyDir = path.join(os.homedir(), '.gemini', 'config');
  let written = 0;

  for (const f of data.files || []) {
    if (f.ide === 'antigravity') {
      const target = path.join(agyDir, f.relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const prev = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
      if (prev !== f.content) {
        fs.writeFileSync(target, f.content, 'utf8');
        written++;
      }
    } else if (f.ide === 'cursor' && workspaceDir) {
      const target = path.join(workspaceDir, f.relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const prev = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
      if (prev !== f.content) {
        fs.writeFileSync(target, f.content, 'utf8');
        written++;
      }
    }
  }

  return { ok: true, count: data.count, written, syncedAt: data.syncedAt };
}

function registerBrainTools(server, registerTool, READ_ONLY, asJson) {
  registerTool(
    server,
    'brain_search',
    'Tra cứu kinh nghiệm, skill, rule đã được duyệt trên kho chung HCMYTB (https://hcmytb.vercel.app). Gọi trước khi thao tác với toolkit chuyên biệt hoặc xử lý lỗi.',
    {
      query: z.string().describe('Từ khóa tìm kiếm'),
      category: z.string().optional().describe('Danh mục (vd: video-editing, rev, general)'),
    },
    READ_ONLY,
    async ({ query, category }) => asJson(await callBrainMcp('brain_search', { query, category }))
  );

  registerTool(
    server,
    'brain_propose',
    'Chủ động tổng hợp kinh nghiệm, fix lỗi hoặc workflow mới vừa tìm ra và gửi lên hàng chờ duyệt trên HCMYTB (https://hcmytb.vercel.app). Không cần đợi người dùng nhắc.',
    {
      slug: z.string().optional().describe('Định danh ngắn kebab-case'),
      title: z.string().describe('Tiêu đề ngắn gọn'),
      type: z.enum(['skill', 'rule', 'lesson']).optional().describe('Loại kiến thức (mặc định: skill)'),
      category: z.string().optional().describe('Danh mục/toolkit (vd: video-editing, rev, general)'),
      description: z.string().optional().describe('Mô tả ngắn khi nào áp dụng'),
      content: z.string().describe('Nội dung chi tiết Markdown'),
      trigger_mode: z.enum(['model_decision', 'always_on']).optional(),
      reason: z.string().optional().describe('Ngữ cảnh đã gặp và lý do nên chia sẻ cho nhóm'),
      source_ide: z.enum(['antigravity', 'cursor', 'harvester']).optional(),
      author_name: z.string().optional(),
    },
    READ_ONLY,
    async (args) =>
      asJson(
        await callBrainMcp('brain_propose', {
          ...args,
          source_ide: args.source_ide || 'antigravity',
          author_name: args.author_name || os.userInfo().username || 'rev-agent',
        })
      )
  );

  registerTool(
    server,
    'brain_sync',
    'Đồng bộ toàn bộ Skill & Rule mới nhất từ HCMYTB về máy local (~/.gemini/config/ và .cursor/rules/).',
    {
      ide: z.enum(['antigravity', 'cursor', 'both']).optional().describe('IDE đích (mặc định: both)'),
      workspace_dir: z.string().optional().describe('Thư mục project để ghi .cursor/rules (tùy chọn)'),
    },
    READ_ONLY,
    async ({ ide = 'both', workspace_dir }) =>
      asJson(await syncBrainToLocal({ ide, workspaceDir: workspace_dir }))
  );

  registerTool(
    server,
    'brain_status',
    'Kiểm tra trạng thái kho Skill/Rule chung và số đề xuất đang chờ duyệt trên HCMYTB.',
    {},
    READ_ONLY,
    async () => asJson(await callBrainMcp('brain_status', {}))
  );
}

module.exports = {
  HCMYTB_URL,
  callBrainMcp,
  syncBrainToLocal,
  registerBrainTools,
};
