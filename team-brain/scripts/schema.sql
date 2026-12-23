create extension if not exists pgcrypto;

create table if not exists public.knowledge_items (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,
  title text not null,
  type text not null check (type in ('skill', 'rule', 'lesson')),
  category text not null default 'general',
  description text not null default '',
  content text not null,
  trigger_mode text not null default 'model_decision',
  globs text not null default '',
  version int not null default 1,
  updated_by text not null default 'system',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.proposals (
  id uuid primary key default gen_random_uuid(),
  slug text not null,
  title text not null,
  type text not null check (type in ('skill', 'rule', 'lesson')),
  category text not null default 'general',
  description text not null default '',
  content text not null,
  trigger_mode text not null default 'model_decision',
  globs text not null default '',
  reason text not null default '',
  source_ide text not null default 'antigravity',
  author_name text not null default 'member',
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewer_note text not null default '',
  merge_count int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  reviewed_at timestamptz
);

create table if not exists public.item_revisions (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.knowledge_items(id) on delete cascade,
  version int not null,
  content text not null,
  approved_by text not null default 'boss',
  created_at timestamptz not null default now()
);

create index if not exists idx_proposals_status on public.proposals(status, created_at desc);
create index if not exists idx_proposals_slug_pending on public.proposals(slug) where status = 'pending';
create index if not exists idx_knowledge_category on public.knowledge_items(category, updated_at desc);

alter table public.knowledge_items disable row level security;
alter table public.proposals disable row level security;
alter table public.item_revisions disable row level security;

grant usage on schema public to anon, authenticated;
grant all on public.knowledge_items to anon, authenticated;
grant all on public.proposals to anon, authenticated;
grant all on public.item_revisions to anon, authenticated;

insert into public.knowledge_items (slug, title, type, category, description, content, trigger_mode, updated_by)
values (
  'team-brain-auto-learn',
  'Team Brain — Tự động tra cứu & tích lũy kinh nghiệm chung',
  'rule',
  'general',
  'Bắt buộc Agent tự tra bộ não chung trước khi làm việc và tự tổng hợp kinh nghiệm mới đẩy lên hàng chờ duyệt sau khi hoàn thành task.',
  E'# Team Brain Auto-Learn Rule\n\n1. **Trước khi thực hiện tác vụ mới hoặc thao tác với toolkit chuyên biệt** (vd: edit video, ffmpeg, build, deploy):\n   - Tự động gọi `brain_search` (MCP `team-brain`) với từ khóa liên quan để lấy kinh nghiệm/skill đã được sếp duyệt.\n2. **Ngay sau khi giải quyết xong lỗi khó, tìm ra workaround, hoặc hoàn thành workflow mới có giá trị tái sử dụng cho cả nhóm**:\n   - Tự kiểm tra bằng `brain_search` xem kinh nghiệm này đã có chưa.\n   - Nếu chưa có hoặc cần bổ sung, **chủ động** tổng hợp thành Skill/Rule/Lesson ngắn gọn, rõ bước làm và gọi `brain_propose` đẩy lên hàng chờ sếp duyệt mà **không cần người dùng nhắc**.\n3. Chỉ đẩy kiến thức thực sự hữu ích, có thể tái sử dụng; bỏ qua các thao tác lặt vặt.',
  'always_on',
  'system'
)
on conflict (slug) do nothing;
