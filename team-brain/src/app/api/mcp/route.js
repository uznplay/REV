import { NextResponse } from 'next/server';
import { createOrMergeProposal, listKnowledge, listProposals } from '@/lib/supabase';
import { formatForAntigravity, formatForCursor } from '@/lib/formatters';

export const dynamic = 'force-dynamic';

const SERVER_INFO = {
  name: 'team-brain',
  version: '1.0.0',
};

const TOOLS = [
  {
    name: 'brain_search',
    description:
      'Tìm kiếm nhanh skill, rule, kinh nghiệm đã được sếp duyệt từ bộ não chung trên đám mây (vd: edit video, ffmpeg, build, bugfix). Hãy gọi trước khi bắt tay vào tác vụ chuyên biệt.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Từ khóa tìm kiếm (tiếng Việt hoặc tiếng Anh)' },
        category: { type: 'string', description: 'Danh mục (vd: video-editing, general, dev)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'brain_propose',
    description:
      'Chủ động tổng hợp kinh nghiệm, cách fix lỗi hoặc workflow mới vừa tích lũy được và gửi lên hàng chờ Sếp duyệt (tự động gộp nếu cùng chủ đề đang chờ duyệt). Không cần đợi người dùng nhắc.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Định danh ngắn kebab-case (vd: video-toolkit-export-audio)' },
        title: { type: 'string', description: 'Tiêu đề ngắn gọn, dễ hiểu' },
        type: { type: 'string', enum: ['skill', 'rule', 'lesson'], description: 'Loại kiến thức' },
        category: { type: 'string', description: 'Danh mục/toolkit (vd: video-editing, rev, general)' },
        description: { type: 'string', description: 'Mô tả 1-2 câu khi nào áp dụng' },
        content: { type: 'string', description: 'Nội dung chi tiết Markdown (các bước, lệnh, lưu ý)' },
        trigger_mode: { type: 'string', enum: ['model_decision', 'always_on'], default: 'model_decision' },
        reason: { type: 'string', description: 'Ngữ cảnh/lỗi thực tế đã gặp và lý do nên lưu cho cả nhóm' },
        source_ide: { type: 'string', enum: ['antigravity', 'cursor', 'harvester'], default: 'antigravity' },
        author_name: { type: 'string', description: 'Tên thành viên hoặc máy gửi lên' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'brain_sync',
    description:
      'Lấy toàn bộ Skill & Rule chính thức mới nhất từ bộ não chung, đã format sẵn cho Antigravity (SKILL.md/rules/*.md) hoặc Cursor (.cursor/rules/*.mdc).',
    inputSchema: {
      type: 'object',
      properties: {
        ide: { type: 'string', enum: ['antigravity', 'cursor', 'both'], default: 'both' },
        category: { type: 'string', description: 'Lọc theo danh mục (tùy chọn)' },
      },
    },
  },
  {
    name: 'brain_status',
    description: 'Xem thống kê nhanh số lượng Skill/Rule chính thức và các đề xuất đang chờ Sếp duyệt.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === 'brain_search') {
    const items = await listKnowledge({
      query: args.query || '',
      category: args.category || 'all',
    });
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              found: items.length,
              items: items.map((i) => ({
                slug: i.slug,
                title: i.title,
                type: i.type,
                category: i.category,
                version: i.version,
                description: i.description,
                content: i.content,
              })),
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === 'brain_propose') {
    const result = await createOrMergeProposal(args);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              ok: true,
              merged: result.merged,
              status: result.proposal.status,
              id: result.proposal.id,
              slug: result.proposal.slug,
              message: result.merged
                ? 'Đã cập nhật gộp vào đề xuất đang chờ Sếp duyệt.'
                : 'Đã gửi kinh nghiệm mới lên hàng chờ Sếp duyệt.',
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === 'brain_sync') {
    const ide = (args.ide || 'both').toLowerCase();
    const items = await listKnowledge({ category: args.category || 'all' });
    const files = [];
    for (const item of items) {
      if (ide === 'antigravity' || ide === 'both') {
        files.push({ ide: 'antigravity', slug: item.slug, version: item.version, ...formatForAntigravity(item) });
      }
      if (ide === 'cursor' || ide === 'both') {
        files.push({ ide: 'cursor', slug: item.slug, version: item.version, ...formatForCursor(item) });
      }
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ count: items.length, files }, null, 2),
        },
      ],
    };
  }

  if (name === 'brain_status') {
    const [items, pending] = await Promise.all([
      listKnowledge(),
      listProposals({ status: 'pending' }),
    ]);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              approved_count: items.length,
              pending_proposals: pending.length,
              latest_items: items.slice(0, 5).map((i) => `${i.slug} (v${i.version})`),
            },
            null,
            2
          ),
        },
      ],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    server: SERVER_INFO,
    tools: TOOLS.map((t) => t.name),
  });
}

export async function POST(request) {
  let id = null;
  try {
    const msg = await request.json();
    id = msg.id ?? null;

    if (msg.method === 'initialize') {
      return NextResponse.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
    }

    if (msg.method === 'notifications/initialized') {
      return new NextResponse(null, { status: 204 });
    }

    if (msg.method === 'tools/list') {
      return NextResponse.json({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      });
    }

    if (msg.method === 'tools/call') {
      const result = await handleToolCall(msg.params?.name, msg.params?.arguments || {});
      return NextResponse.json({
        jsonrpc: '2.0',
        id,
        result,
      });
    }

    return NextResponse.json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    });
  } catch (err) {
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err.message || 'Internal MCP error' },
      },
      { status: 200 }
    );
  }
}
