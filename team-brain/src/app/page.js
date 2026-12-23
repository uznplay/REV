'use client';

import { useEffect, useState } from 'react';

export default function HomePage() {
  const [tab, setTab] = useState('pending');
  const [proposals, setProposals] = useState([]);
  const [items, setItems] = useState([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState(null);
  const [editDraft, setEditDraft] = useState({ title: '', category: '', content: '', trigger_mode: 'model_decision' });
  const [newForm, setNewForm] = useState({
    title: '',
    type: 'skill',
    category: 'video-editing',
    description: '',
    content: '',
    trigger_mode: 'model_decision',
  });
  const [toast, setToast] = useState('');

  async function refresh() {
    setLoading(true);
    try {
      const [pRes, kRes] = await Promise.all([
        fetch('/api/proposals').then((r) => r.json()),
        fetch(`/api/knowledge${query ? `?q=${encodeURIComponent(query)}` : ''}`).then((r) => r.json()),
      ]);
      if (pRes.ok) setProposals(pRes.proposals || []);
      if (kRes.ok) setItems(kRes.items || []);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  function notify(msg) {
    setToast(msg);
    setTimeout(() => setToast(''), 3000);
  }

  async function handleApprove(proposal, useOverrides = false) {
    const payload = useOverrides
      ? { action: 'approve', overrides: editDraft }
      : { action: 'approve' };
    const res = await fetch(`/api/proposals/${proposal.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => r.json());
    if (res.ok) {
      setEditingId(null);
      notify(`Đã duyệt "${res.item.title}" (v${res.item.version}) vào bộ skill chung!`);
      refresh();
    } else {
      notify(`Lỗi: ${res.error}`);
    }
  }

  async function handleReject(proposal) {
    const note = window.prompt('Lý do từ chối (có thể bỏ trống):', '') ?? '';
    const res = await fetch(`/api/proposals/${proposal.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reject', reviewer_note: note }),
    }).then((r) => r.json());
    if (res.ok) {
      notify('Đã từ chối đề xuất.');
      refresh();
    }
  }

  async function handleCreateDirect(e) {
    e.preventDefault();
    const res = await fetch('/api/knowledge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...newForm, updated_by: 'boss' }),
    }).then((r) => r.json());
    if (res.ok) {
      setNewForm({ title: '', type: 'skill', category: 'video-editing', description: '', content: '', trigger_mode: 'model_decision' });
      setTab('knowledge');
      notify(`Đã thêm "${res.item.title}" vào kho chung!`);
      refresh();
    } else {
      notify(`Lỗi: ${res.error}`);
    }
  }

  const pendingList = proposals.filter((p) => p.status === 'pending');
  const historyList = proposals.filter((p) => p.status !== 'pending');

  return (
    <main className="container">
      <header className="header">
        <div className="title">
          <h1>HCMYTB</h1>
        </div>
        <div className="stats">
          <div className="stat-pill">Chờ duyệt: <strong>{pendingList.length}</strong></div>
          <div className="stat-pill">Kho chung: <strong>{items.length}</strong></div>
        </div>
      </header>

      {toast && (
        <div className="card" style={{ borderColor: 'var(--green)', marginBottom: 16 }}>
          {toast}
        </div>
      )}

      <div className="tabs">
        <button className={`tab ${tab === 'pending' ? 'active' : ''}`} onClick={() => setTab('pending')}>
          Chờ duyệt ({pendingList.length})
        </button>
        <button className={`tab ${tab === 'knowledge' ? 'active' : ''}`} onClick={() => setTab('knowledge')}>
          Kho Skill &amp; Rule chung ({items.length})
        </button>
        <button className={`tab ${tab === 'add' ? 'active' : ''}`} onClick={() => setTab('add')}>
          + Thêm trực tiếp
        </button>
        <button className={`tab ${tab === 'history' ? 'active' : ''}`} onClick={() => setTab('history')}>
          Lịch sử duyệt ({historyList.length})
        </button>
        <button className={`tab ${tab === 'setup' ? 'active' : ''}`} onClick={() => setTab('setup')}>
          Kết nối IDE
        </button>
      </div>

      {tab === 'pending' && (
        <section>
          {loading && <p style={{ color: 'var(--muted)' }}>Đang tải...</p>}
          {!loading && pendingList.length === 0 && (
            <div className="card">Chưa có kinh nghiệm nào đang chờ duyệt.</div>
          )}
          {pendingList.map((p) => {
            const isEditing = editingId === p.id;
            return (
              <div className="card" key={p.id}>
                <div className="card-head">
                  <div>
                    <strong>{p.title}</strong>
                    <div className="badges">
                      <span className="badge pending">pending</span>
                      <span className="badge">{p.type}</span>
                      <span className="badge">{p.category}</span>
                      <span className="badge">từ: {p.source_ide}</span>
                      <span className="badge">bởi: {p.author_name}</span>
                      {p.merge_count > 1 && <span className="badge">gộp {p.merge_count} lần</span>}
                    </div>
                  </div>
                  <code style={{ color: 'var(--muted)', fontSize: 12 }}>{p.slug}</code>
                </div>

                {p.reason && (
                  <p style={{ color: 'var(--muted)', fontSize: 13, margin: '6px 0' }}>
                    <strong>Ngữ cảnh:</strong> {p.reason}
                  </p>
                )}

                {isEditing ? (
                  <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
                    <input
                      value={editDraft.title}
                      onChange={(e) => setEditDraft({ ...editDraft, title: e.target.value })}
                      placeholder="Tiêu đề"
                    />
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        value={editDraft.category}
                        onChange={(e) => setEditDraft({ ...editDraft, category: e.target.value })}
                        placeholder="Danh mục (vd: video-editing)"
                      />
                      <select
                        value={editDraft.trigger_mode}
                        onChange={(e) => setEditDraft({ ...editDraft, trigger_mode: e.target.value })}
                      >
                        <option value="model_decision">Theo ngữ cảnh (model_decision)</option>
                        <option value="always_on">Luôn bật (always_on)</option>
                      </select>
                    </div>
                    <textarea
                      value={editDraft.content}
                      onChange={(e) => setEditDraft({ ...editDraft, content: e.target.value })}
                    />
                    <div className="actions">
                      <button className="btn btn-approve" onClick={() => handleApprove(p, true)}>
                        Lưu &amp; Duyệt
                      </button>
                      <button className="btn btn-secondary" onClick={() => setEditingId(null)}>
                        Hủy sửa
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <pre>{p.content}</pre>
                    <div className="actions">
                      <button className="btn btn-approve" onClick={() => handleApprove(p, false)}>
                        ✓ Duyệt &amp; Chia sẻ cho nhóm
                      </button>
                      <button
                        className="btn btn-secondary"
                        onClick={() => {
                          setEditingId(p.id);
                          setEditDraft({
                            title: p.title,
                            category: p.category,
                            content: p.content,
                            trigger_mode: p.trigger_mode || 'model_decision',
                          });
                        }}
                      >
                        Sửa trước khi duyệt
                      </button>
                      <button className="btn btn-reject" onClick={() => handleReject(p)}>
                        ✕ Từ chối
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </section>
      )}

      {tab === 'knowledge' && (
        <section>
          <div className="toolbar">
            <input
              style={{ flex: 1, minWidth: 240 }}
              placeholder="Tìm theo từ khóa (vd: video, ffmpeg, rule...)"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button className="btn btn-primary" onClick={refresh}>Tìm kiếm</button>
          </div>
          {items.map((item) => (
            <div className="card" key={item.id}>
              <div className="card-head">
                <div>
                  <strong>{item.title}</strong>
                  <div className="badges">
                    <span className="badge approved">v{item.version}</span>
                    <span className="badge">{item.type}</span>
                    <span className="badge">{item.category}</span>
                    <span className="badge">{item.trigger_mode}</span>
                  </div>
                </div>
                <code style={{ color: 'var(--muted)', fontSize: 12 }}>{item.slug}</code>
              </div>
              {item.description && <p style={{ color: 'var(--muted)', fontSize: 13 }}>{item.description}</p>}
              <pre>{item.content}</pre>
            </div>
          ))}
        </section>
      )}

      {tab === 'add' && (
        <form className="card" onSubmit={handleCreateDirect} style={{ display: 'grid', gap: 12 }}>
          <h3 style={{ margin: 0 }}>Thêm Skill / Rule chuẩn trực tiếp</h3>
          <input
            required
            placeholder="Tiêu đề (vd: Quy trình cắt ghép Video Toolkit)"
            value={newForm.title}
            onChange={(e) => setNewForm({ ...newForm, title: e.target.value })}
          />
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <select value={newForm.type} onChange={(e) => setNewForm({ ...newForm, type: e.target.value })}>
              <option value="skill">Skill</option>
              <option value="rule">Rule</option>
              <option value="lesson">Lesson</option>
            </select>
            <input
              placeholder="Danh mục (vd: video-editing)"
              value={newForm.category}
              onChange={(e) => setNewForm({ ...newForm, category: e.target.value })}
            />
            <select
              value={newForm.trigger_mode}
              onChange={(e) => setNewForm({ ...newForm, trigger_mode: e.target.value })}
            >
              <option value="model_decision">Theo ngữ cảnh</option>
              <option value="always_on">Luôn bật (Always On)</option>
            </select>
          </div>
          <input
            placeholder="Mô tả ngắn khi nào AI áp dụng"
            value={newForm.description}
            onChange={(e) => setNewForm({ ...newForm, description: e.target.value })}
          />
          <textarea
            required
            placeholder="Nội dung chi tiết (Markdown)..."
            value={newForm.content}
            onChange={(e) => setNewForm({ ...newForm, content: e.target.value })}
          />
          <div>
            <button className="btn btn-primary" type="submit">Lưu vào kho chung</button>
          </div>
        </form>
      )}

      {tab === 'history' && (
        <section>
          {historyList.map((p) => (
            <div className="card" key={p.id}>
              <div className="card-head">
                <strong>{p.title}</strong>
                <span className={`badge ${p.status}`}>{p.status}</span>
              </div>
              <div className="badges">
                <span className="badge">{p.type}</span>
                <span className="badge">{p.category}</span>
                <span className="badge">{p.source_ide}</span>
                {p.reviewer_note && <span className="badge">Ghi chú: {p.reviewer_note}</span>}
              </div>
            </div>
          ))}
        </section>
      )}

      {tab === 'setup' && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Cài đặt nhanh cho Antigravity &amp; Cursor</h3>
          <p style={{ color: 'var(--muted)', fontSize: 14 }}>
            Trỏ MCP Server tới endpoint <code>/api/mcp</code> trên domain Vercel này, và chạy script đồng bộ + Auto-Harvester trên máy thành viên.
          </p>
          <pre>{`// Antigravity (~/.gemini/antigravity/mcp_config.json) & Cursor (.cursor/mcp.json)
{
  "mcpServers": {
    "team-brain": {
      "serverUrl": "${typeof window !== 'undefined' ? window.location.origin : 'https://your-app.vercel.app'}/api/mcp"
    }
  }
}`}</pre>
        </div>
      )}
    </main>
  );
}
