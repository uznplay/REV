'use strict';

/**
 * Pure, testable Muse Studio automation logic.
 * Encodes all proven scheduling, detour-escape, prompt-templating,
 * reference-pairing, reply-classification, nudge, proxy-parsing,
 * and cookie-import rules with zero Electron coupling.
 */

const path = require('path');

const DEFAULT_APP_URL = 'https://muse.ai/';

const DEFAULT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '4:5', '2:3', '3:2'];

const DEFAULT_TEMPLATES = {
  image_template:
    'Generate {count} image(s) in aspect ratio {ratio}: {prompt}',
  image_ref_template:
    'Using the attached reference image(s) while keeping subject identity, colors, and proportions consistent, generate {count} image(s) in aspect ratio {ratio}: {prompt}',
  video_template:
    'Generate a video in aspect ratio {ratio}: {prompt}',
  video_ref_template:
    'Animate the attached reference image(s) into a smooth video in aspect ratio {ratio}, preserving subject appearance and scene continuity: {prompt}',
  keyframe_template:
    'Combine all attached reference images into one crisp, cohesive keyframe image in aspect ratio {ratio} ready to animate: {prompt}',
  keyframe_video_template:
    'Animate this exact keyframe image smoothly in aspect ratio {ratio}, keeping the exact characters, framing, lighting, and background: {prompt}',
};

const DEFAULT_SELECTORS = {
  composer: 'textarea, [contenteditable="true"][role="textbox"], [data-testid*="composer"] textarea, [data-testid*="chat-input"]',
  sendButton: 'button[type="submit"], button[aria-label*="Send" i], button[aria-label*="Gửi" i], [data-testid*="send"]',
  fileInput: 'input[type="file"]',
  newChatButton: 'a[href="/"], button[aria-label*="New chat" i], button[aria-label*="Cuộc trò chuyện mới" i], button[aria-label*="new side chat" i], button[aria-label*="Đoạn chat phụ mới" i], [data-testid="hatch-chat-switcher-trigger"]',
  approveButton: 'button',
  assistantMessage: '[data-testid*="assistant"], [data-message-author-role="assistant"], div[dir="auto"]',
  mediaImg: 'img[src^="blob:"], img[src^="https://"]',
  mediaVideo: 'video[src], video source[src]',
  stopButton: 'button[aria-label*="Stop" i], button[aria-label*="Dừng" i]',
  alertBanner: '[role="alert"], [data-testid*="error" i], [data-testid*="toast" i]',
};

const DEFAULT_SETTINGS = {
  app_url: DEFAULT_APP_URL,
  output_dir: '',
  image_format: 'png', // png | jpg | original
  subfolder_by_project: true,
  image_timeout: 180,
  video_timeout: 420,
  retry_count: 1,
  nudge_count: 0, // Mặc định 0: tránh tự spam prompt nhắc lại gây đốt quota video trên Muse
  delay_between_tasks: 12,
  min_account_gap_seconds: 25, // Giãn cách tối thiểu giữa 2 task trên CÙNG 1 TK để chống hourly/daily limit
  quota_stop_percent: 95,
  video_keyframe: 'off', // off | auto | always
  auto_approve: true,
  browser_visibility: 'offscreen', // offscreen | visible | headless
  login_mode: 'auto', // auto | manual
  close_idle_minutes: 10,
  concurrent_accounts: 16,
  total_threads: 6,
  global_account_threads: null, // null = per-account threads; number > 0 = override all accounts
  schedule_mode: 'rotate', // rotate | sequential
  require_proxy: true,
  max_accounts_per_proxy: 2,
  hma_fallback_enabled: true, // Mặc định BẬT khi máy có HMA + License hợp lệ
  hma_onboarding_asked: false, // Chỉ hiện bảng hỏi dùng HMA Fallback đúng 1 lần duy nhất
  hma_auto_disabled: false, // Tự động bật cờ này khi hệ thống tự disable do gỡ HMA hoặc chưa có License
  hma_country: 'ca',
  hma_auto_disconnect: true, // Tự tắt HMA khi xong đợt fallback / trước khi chạy Proxy để không kẹt proxy toàn máy
  hma_rotate_every_tasks: 6, // Tự xoay IP/thành phố Canada sau mỗi N tác vụ trên HMA
  supabase_url: 'https://ypgvnzjbftdjuhciupzq.supabase.co',
  supabase_key: '', // KHÔNG lưu key trong git — người dùng tự nhập trong tab Cài đặt
  supabase_enabled: true,
  selectors: '{}',
  ffmpeg_path: 'ffmpeg',
  ...DEFAULT_TEMPLATES,
};

const APPROVE_LABEL_RE = /^(approve|allow|confirm|yes,?\s*proceed|continue|create anyway|cho phép|đồng ý|xác nhận|tiếp tục)$/i;

const ACCOUNT_DETOUR_HOSTS = [
  'accountscenter.meta.com',
  'accounts.meta.com',
  'accountscenter.facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'www.instagram.com',
  'auth.meta.com',
];

const MUSE_ALLOWED_HOSTS = [
  'www.meta.ai',
  'meta.ai',
  'muse.ai',
  'www.muse.ai',
];

function safeHost(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Only allow credentials/automation on verified HTTPS Muse/Meta AI origins.
 */
function isMuseOrigin(rawUrl, configuredAppUrl = DEFAULT_APP_URL) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    const cfgHost = safeHost(configuredAppUrl);
    if (cfgHost && (h === cfgHost || h.endsWith(`.${cfgHost.replace(/^www\./, '')}`))) {
      return true;
    }
    return MUSE_ALLOWED_HOSTS.includes(h) || h.endsWith('.meta.ai');
  } catch {
    return false;
  }
}

/**
 * Detect when Meta redirects a session onto an account-center / checkpoint detour.
 */
function isAccountDetour(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const h = u.hostname.toLowerCase();
    const p = u.pathname.toLowerCase();
    if (ACCOUNT_DETOUR_HOSTS.some((dh) => h === dh || h.endsWith(`.${dh}`))) {
      return true;
    }
    if (/\/(login|signin|checkpoint|two_factor|verify|auth|consent|aymh|accountscenter)\b/.test(p)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function detourWhere(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (/checkpoint|two_factor|verify/.test(u.pathname.toLowerCase())) return 'checkpoint';
    if (/login|signin|auth|aymh/.test(u.pathname.toLowerCase())) return 'login';
    if (u.hostname.includes('accountscenter')) return 'accounts_center';
    if (u.hostname.includes('facebook') || u.hostname.includes('instagram')) return 'social_sso';
    return 'off_origin';
  } catch {
    return 'unknown';
  }
}

function isOffMuse(rawUrl, configuredAppUrl = DEFAULT_APP_URL) {
  if (!rawUrl || rawUrl === 'about:blank') return true;
  return !isMuseOrigin(rawUrl, configuredAppUrl);
}

/**
 * Merge user JSON selector overrides on top of defaults.
 */
function loadSelectors(overrideRaw) {
  const merged = { ...DEFAULT_SELECTORS };
  if (!overrideRaw) return merged;
  try {
    const parsed = typeof overrideRaw === 'string' ? JSON.parse(overrideRaw) : overrideRaw;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim()) merged[k] = v.trim();
      }
    }
  } catch {
    // Ignore malformed override JSON and fall back to defaults.
  }
  return merged;
}

/**
 * Classify a text-only reply (or alert banner) from Muse when no media was produced yet.
 * Returns:
 *   'quota'       - account reached daily/usage limit (mark exhausted + failover)
 *   'unsupported' - feature/video unavailable on this account/region (fail fast or failover)
 *   'refusal'     - safety/policy refusal (nudge with softened wording)
 *   'clarify'     - Muse asked a question/confirmation instead of generating (nudge directly)
 *   'busy'        - temporary rate limit / still working (wait or retry)
 *   'error'       - server/generation error (retry/nudge)
 *   'empty'       - blank text
 *   'text'        - generic text-only reply (nudge to produce media)
 */
function classifyReply(text) {
  const t = String(text || '').trim().toLowerCase();
  if (!t) return 'empty';
  if (/(weekly\s+(?:video|image)?\s*(?:generation\s+|rate\s+)*limit|hard\s+(?:video|image)?\s*limit|for\s+the\s+last\s+7\s+days|7[-\s]*day\s+(?:video|image)?\s*(?:generation\s+|rate\s+)*limit|next\s+week|giới hạn.*hàng tuần|đạt giới hạn.*tuần|giới hạn tuần|hết lượt tuần)/.test(t)) {
    return 'weekly_limit';
  }
  if (/(video_daily_budget_exhausted|daily\s+(?:video|image)?\s*(?:generation\s+|budget\s+|usage\s+)*limit|come back tomorrow|try again tomorrow|giới hạn.*(?:hàng\s+)?ngày|hết lượt (?:hôm nay|ngày)|quay lại vào ngày mai)/.test(t)) {
    return 'daily_limit';
  }
  if (/(hourly\s+(?:video|image)?\s*(?:generation\s+|rate\s+)*limit|video\s+rate\s+limit|rate\s+limit|too many requests|limit is still in effect|as soon as (?:the )?limit resets|when (?:the )?limit resets|blocking generation|until it resets|reached your limit|out of credits|quota exceeded|usage limit|limit reached|too many images|too many videos|you've hit the limit|hết lượt|hết hạn mức|đạt giới hạn|quá giới hạn)/.test(t)) {
    return 'quota';
  }
  if (/(isn't available (?:for|to) this account|not available (?:for|to) this account|isn't available in (?:your|this account's|its)|not available in (?:your|this account's|its) (?:country|region)|unavailable (?:for this account|in (?:your|this account's|its) (?:country|region))|video generation (?:is not|isn't) (?:supported|available)|can't generate videos? yet|feature isn't available|retrying won't help|chưa hỗ trợ (?:ở|tại) khu vực|không khả dụng (?:tại|cho tài khoản))/.test(t)) {
    return 'unsupported';
  }
  if (/(can't generate|cannot generate|can't create|cannot create|can't depict|cannot depict|can't help with|cannot help with|unable to (?:create|generate|depict|fulfill)|wasn't able to (?:create|generate)|couldn't (?:create|generate)|couldn't be (?:generated|produced|created)|wasn't (?:generated|produced|created)|no (?:clip|video|mp4|image) was (?:generated|produced)|against (?:my|our) (?:guidelines|policies|standards)|violates|safety guidelines|community standards|content policy|blocked by|not allowed|inappropriate|try a different prompt|describe something else|i'm sorry, i can't|không thể tạo|không tạo được|từ chối|vi phạm chính sách|vi phạm tiêu chuẩn|nội dung nhạy cảm|không được phép|thử mô tả khác|xin lỗi.*không thể)/.test(t)) {
    return 'refusal';
  }
  if (/(which (style|option|one|version|aspect|format)|would you like|do you want me to|could you clarify|please clarify|please confirm|let me know|before i (create|generate)|should i proceed|bạn muốn chọn|bạn có muốn|xác nhận giúp|vui lòng làm rõ|trước khi tôi tạo|\?\s*$)/.test(t)) {
    return 'clarify';
  }
  if (/(already generating|i'll send (it|each|that|the)|when it('s| is) ready|once it('s| is) ready|as soon as it('s| is| finishes)|i'm (animating|generating|creating|making|putting together|rendering|working on)|i am (animating|generating|creating|rendering|working on)|generating (it|that|your|the) |animating (it|that|your|the) |creating (it|that|your|the) |putting (that|it|the) .* together|starting (the|that|your)|on it\s*[—\-!.,]|working on it now|here'?s your|your (image|video|animation|clip|render) is ready|đây là (ảnh|video)|đang (tạo|dựng|vẽ|xử lý)|sẽ gửi ngay khi)/.test(t)) {
    return 'working';
  }
  if (/(still working|please wait|try again in|slow down|didn't generate|did not generate|was busy|generation was busy|try .{0,45} again (in a few|later)|đợi chút|thử lại sau|thử lại sau vài phút|quá nhiều yêu cầu|hệ thống đang bận)/.test(t)) {
    return 'busy';
  }
  if (/(something went wrong|error occurred|failed to generate|failed to load|network error|temporarily unavailable|unable to load|please try again|server error|đã xảy ra lỗi|có lỗi xảy ra|lỗi kết nối|thất bại|không tải được)/.test(t)) {
    return 'error';
  }
  return 'text';
}

/**
 * Build an automatic follow-up nudge message inside the same Muse chat thread.
 */
function nudgeText(kind, taskType = 'image', ratio = '16:9', attempt = 1) {
  const media = taskType === 'video' ? 'video' : 'image';
  if (kind === 'refusal') {
    return attempt <= 1
      ? `Please create a safe, policy-compliant, realistic documentary-style ${media} in ${ratio} capturing the same core scene directly without asking follow-up questions.`
      : `Please generate a softened, family-friendly natural version of that ${media} in ${ratio} right now. Do not reply with text only — produce the ${media}.`;
  }
  if (kind === 'clarify') {
    return `Please choose the best natural realistic option yourself and generate the ${media} directly right now in aspect ratio ${ratio}.`;
  }
  if (kind === 'error' || kind === 'busy') {
    return `Please retry generating the ${media} directly now in aspect ratio ${ratio}.`;
  }
  return `Please generate the ${media} directly now in aspect ratio ${ratio}. Do not ask questions or describe it in text only.`;
}

function keyframeNeeded(mode, refCount) {
  if (mode === 'always') return refCount > 0;
  if (mode === 'auto') return refCount >= 2;
  return false;
}

function applyTemplate(template, vars = {}) {
  const tpl = String(template || '{prompt}');
  return tpl
    .replace(/\{prompt\}/g, String(vars.prompt || '').trim())
    .replace(/\{ratio\}/g, String(vars.ratio || '16:9').trim())
    .replace(/\{count\}/g, String(vars.count || 1).trim())
    .replace(/\s+\n/g, '\n')
    .trim();
}

function buildPromptForTask(task, settings, step = 'main') {
  const refs = Array.isArray(task.refs) ? task.refs : [];
  const hasRefs = refs.length > 0;
  const vars = {
    prompt: task.prompt,
    ratio: task.ratio || '16:9',
    count: task.type === 'video' ? 1 : Math.min(4, Math.max(1, Number(task.count) || 1)),
  };
  if (step === 'keyframe') {
    return applyTemplate(settings.keyframe_template || DEFAULT_TEMPLATES.keyframe_template, vars);
  }
  if (step === 'keyframe_video') {
    return applyTemplate(settings.keyframe_video_template || DEFAULT_TEMPLATES.keyframe_video_template, vars);
  }
  if (task.type === 'video') {
    return applyTemplate(
      hasRefs ? settings.video_ref_template || DEFAULT_TEMPLATES.video_ref_template : settings.video_template || DEFAULT_TEMPLATES.video_template,
      vars
    );
  }
  return applyTemplate(
    hasRefs ? settings.image_ref_template || DEFAULT_TEMPLATES.image_ref_template : settings.image_template || DEFAULT_TEMPLATES.image_template,
    vars
  );
}

/**
 * Split raw prompt textarea into clean individual prompts.
 * Empty separator = one prompt per non-empty line.
 */
function parsePrompts(rawText, separator = '') {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const sep = String(separator || '');
  if (sep.length > 0) {
    return text
      .split(sep)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

function stripExt(filePath) {
  const base = path.basename(String(filePath || ''));
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(0, idx) : base;
}

/**
 * Pair reference images with prompts according to mode:
 *  - 'pair':   prompt[i] <-> refs[i] (if present)
 *  - 'shared': every prompt receives all refs
 *  - 'named':  match any ref whose filename stem appears in the prompt (case-insensitive)
 */
function pairReferences(prompts, refs, mode = 'pair') {
  const list = Array.isArray(prompts) ? prompts : [];
  const files = Array.isArray(refs) ? refs.filter(Boolean) : [];
  if (!files.length) return list.map(() => []);

  if (mode === 'shared') {
    return list.map(() => [...files]);
  }
  if (mode === 'named') {
    const entries = files.map((f) => ({
      file: f,
      stem: stripExt(f).toLowerCase(),
      base: path.basename(f).toLowerCase(),
    }));
    return list.map((prompt) => {
      const p = String(prompt || '').toLowerCase();
      return entries
        .filter((e) => (e.stem.length >= 2 && p.includes(e.stem)) || p.includes(e.base))
        .map((e) => e.file);
    });
  }
  // default: pair 1-to-1
  return list.map((_, i) => (i < files.length ? [files[i]] : []));
}

/**
 * Choose next eligible account matching TRBADAI's exact multi-layer scheduler:
 *  - Tracks `img_threads` and `vid_threads` SEPARATELY per account.
 *  - `rotate`: picks eligible account with the fewest running tasks of that type,
 *    tie-broken by round-robin `cursor` (produces exact A -> B -> A -> B spread).
 *  - `sequential`: fills lowest-STT account up to its thread cap before spilling to next.
 */
function pickNextAccount({
  accounts = [],
  runningByAccount = {},
  videoRunningByAccount = {},
  lastActivityByAccount = {},
  minAccountGapMs = 0,
  taskType = 'image',
  quotaStopPercent = 95,
  mode = 'rotate',
  cursor = 0,
  requireProxy = true,
  globalAccountThreads = null,
}) {
  const now = Date.now();
  const countOf = (accId) => Number(runningByAccount[accId] || 0);
  const vidCountOf = (accId) => Number(videoRunningByAccount[accId] || 0);
  const globalCap = Number(globalAccountThreads) > 0 ? Math.max(1, Number(globalAccountThreads)) : 0;
  const wantVideo = taskType === 'video';

  const eligible = accounts
    .filter((acc) => {
      if (!acc || !acc.enabled) return false;
      if (requireProxy && !acc.proxy_id) return false;
      if (acc.cookie_status === 'invalid' || acc.cookie_status === 'logged_out' || acc.cookie_status === 'checkpoint' || (acc.cookie_status === 'unknown' && !(acc.cookie_count > 0))) return false;
      if (acc.quota_exhausted) return false;
      if (acc.cooldown_until && Date.parse(acc.cooldown_until) > now) return false;
      // Separate video rate-limit cooldown so video-limited accounts can still generate 2K images/thumbnails!
      if (wantVideo && acc.video_cooldown_until && Date.parse(acc.video_cooldown_until) > now) return false;
      if (typeof acc.quota_percent === 'number' && acc.quota_percent >= quotaStopPercent) return false;
      // Anti-ban pacing: enforce minimum cooldown gap between consecutive launches on the same account
      if (minAccountGapMs > 0 && lastActivityByAccount[acc.id] && now - lastActivityByAccount[acc.id] < minAccountGapMs) {
        return false;
      }
      // Never stack concurrent tasks on an account that is currently rendering a video (prevents WebSocket cross-talk & "Interrupted")
      if (vidCountOf(acc.id) > 0) return false;
      if (wantVideo) {
        return countOf(acc.id) === 0;
      }
      const rawCap = globalCap || Math.max(1, Number(acc.threads ?? Math.max(Number(acc.img_threads) || 1, Number(acc.vid_threads) || 1)));
      // Cap concurrent image slots per account at 2 max to prevent WebSocket race & Meta rate-limit bans
      const cap = Math.min(2, rawCap);
      return countOf(acc.id) < cap;
    })
    .sort((a, b) => (Number(a.stt) || 0) - (Number(b.stt) || 0));

  if (!eligible.length) return { account: null, nextCursor: cursor };

  if (mode === 'sequential') {
    return { account: eligible[0], nextCursor: cursor };
  }

  // Balanced round-robin: prefer accounts whose proxy isn't currently busy (anti-ban IP spread)
  const minLoad = Math.min(...eligible.map((a) => countOf(a.id)));
  let leastLoaded = eligible.filter((a) => countOf(a.id) === minLoad);
  const busyProxies = new Set(
    accounts
      .filter((a) => a.proxy_id && Number(runningByAccount[a.id] || 0) > 0)
      .map((a) => a.proxy_id)
  );
  const freeProxyGroup = leastLoaded.filter((a) => !a.proxy_id || !busyProxies.has(a.proxy_id));
  if (freeProxyGroup.length > 0) leastLoaded = freeProxyGroup;
  const afterCursor = leastLoaded.find((a) => (Number(a.stt) || 0) > Number(cursor || 0));
  const chosen = afterCursor || leastLoaded[0];
  return { account: chosen, nextCursor: Number(chosen.stt) || 0 };
}

/**
 * Parse flexible proxy lines:
 *   host:port
 *   host:port:user:pass
 *   user:pass@host:port
 *   http://user:pass@host:port
 *   socks5://host:port
 *   Label|host:port:user:pass
 */
function parseProxy(rawLine) {
  const trimmed = String(rawLine || '').trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  let name = '';
  let spec = trimmed;
  if (trimmed.includes('|')) {
    const parts = trimmed.split('|');
    name = parts[0].trim();
    spec = parts.slice(1).join('|').trim();
  }

  let scheme = 'http';
  let rest = spec;
  const schemeMatch = rest.match(/^(https?|socks4|socks5):\/\//i);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    rest = rest.slice(schemeMatch[0].length);
  }

  let username = '';
  let password = '';
  let host = '';
  let port = 0;

  if (rest.includes('@')) {
    const atIdx = rest.lastIndexOf('@');
    const auth = rest.slice(0, atIdx);
    const hostPort = rest.slice(atIdx + 1);
    const colonAuth = auth.indexOf(':');
    if (colonAuth >= 0) {
      username = decodeURIComponent(auth.slice(0, colonAuth));
      password = decodeURIComponent(auth.slice(colonAuth + 1));
    } else {
      username = decodeURIComponent(auth);
    }
    const hp = hostPort.split(':');
    host = hp[0].trim();
    port = Number(hp[1]);
  } else {
    const parts = rest.split(':');
    if (parts.length === 2) {
      host = parts[0].trim();
      port = Number(parts[1]);
    } else if (parts.length === 4) {
      host = parts[0].trim();
      port = Number(parts[1]);
      username = parts[2];
      password = parts[3];
    } else {
      return null;
    }
  }

  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!name) name = `${host}:${port}`;

  return {
    name,
    raw: trimmed,
    scheme,
    host,
    port,
    username,
    password,
    proxyRules: `${scheme}://${host}:${port}`,
  };
}

/**
 * Parse cookies from either JSON array (Cookie-Editor) or Netscape cookies.txt.
 */
function parseCookies(rawInput) {
  const text = String(rawInput || '').trim();
  if (!text) return [];
  if (text.startsWith('[') || text.startsWith('{')) {
    const parsed = JSON.parse(text);
    const arr = Array.isArray(parsed) ? parsed : parsed.cookies || [];
    return arr
      .filter((c) => c && c.name && typeof c.value === 'string')
      .map((c) => ({
        name: String(c.name),
        value: String(c.value),
        domain: String(c.domain || '.meta.ai'),
        path: String(c.path || '/'),
        secure: c.secure !== false,
        httpOnly: Boolean(c.httpOnly),
        sameSite: c.sameSite || undefined,
        expirationDate: c.expirationDate ? Number(c.expirationDate) : undefined,
      }));
  }
  const cookies = [];
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (!l || (l.startsWith('#') && !l.startsWith('#HttpOnly_'))) continue;
    const httpOnly = l.startsWith('#HttpOnly_');
    const clean = httpOnly ? l.slice('#HttpOnly_'.length) : l;
    const cols = clean.split('\t');
    if (cols.length < 7) continue;
    cookies.push({
      domain: cols[0],
      path: cols[2] || '/',
      secure: cols[3].toUpperCase() === 'TRUE',
      httpOnly,
      expirationDate: Number(cols[4]) > 0 ? Number(cols[4]) : undefined,
      name: cols[5],
      value: cols[6],
    });
  }
  return cookies;
}

function sanitizeFilename(name, fallback = 'muse') {
  const clean = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 80);
  return clean || fallback;
}

/**
 * Parse batch-login lines in formats:
 *   email@domain.com | https://mailbox.example/mailbox?email=...
 *   email@domain.com\thttps://mailbox.example/...
 *   email@domain.com
 */
function parseBatchLoginLines(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  const seen = new Set();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let parts = line.includes('|') ? line.split('|') : (line.includes('\t') ? line.split('\t') : line.split(';'));
    const email = String(parts[0] || '').trim();
    const mailboxUrl = String(parts.slice(1).join('|') || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
    if (seen.has(email.toLowerCase())) continue;
    seen.add(email.toLowerCase());
    let validMailbox = '';
    if (mailboxUrl) {
      try {
        const u = new URL(mailboxUrl);
        if (u.protocol === 'https:' || u.protocol === 'http:') validMailbox = u.toString();
      } catch {
        validMailbox = '';
      }
    }
    out.push({ email, mailbox_url: validMailbox });
  }
  return out;
}

/**
 * Extract the most likely verification OTP code (5-8 digits) from mailbox text/HTML.
 * Prefers codes near verification keywords (code, otp, verify, confirm, security, meta, mã).
 */
function extractVerificationCodes(rawText) {
  const text = String(rawText || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
  const prioritized = [];
  const seen = new Set();
  const push = (code) => {
    if (!code || seen.has(code)) return;
    if (/^(19|20)\d{2}$/.test(code)) return;
    seen.add(code);
    prioritized.push(code);
  };

  // 1) Codes appearing right after OTP/verification keywords
  const kwRe = /(?:verification|security|login|confirmation|confirm|otp|one[- ]time|code|mã(?:\s+xác\s+nhận|\s+xác\s+minh|\s+bảo\s+mật)?)\D{0,25}\b(\d{5,8})\b/gi;
  let m;
  while ((m = kwRe.exec(text)) !== null) push(m[1]);

  // 2) Any standalone 6-digit code
  const sixRe = /\b(\d{6})\b/g;
  while ((m = sixRe.exec(text)) !== null) push(m[1]);

  // 3) Fallback: 8-digit code (Meta sometimes uses 8 digits)
  const eightRe = /\b(\d{8})\b/g;
  while ((m = eightRe.exec(text)) !== null) push(m[1]);

  return prioritized;
}

function extractVerificationCode(rawText, ignoreCodes = new Set()) {
  const codes = extractVerificationCodes(rawText);
  return codes.find((c) => !ignoreCodes.has(c)) || '';
}

/**
 * Summarize Muse subscription/quota info from either intercepted JSON (fetchSubscriptionAction)
 * or rendered Settings/Usage dialog text — matching TRBADAI's exact quota logic:
 *   - If Free plan is 100% used but Additional tokens remain (<100%), effective percent = additional %.
 *   - Produces human-readable summary:
 *     "Free plan: X% used · Additional tokens: Y% used (ZM tokens left) · Weekly limit resets on ..."
 */
function summarizeSubscription(rawText = '', jsonObj = null) {
  const text = String(rawText || '');
  let freePct = null;
  let addPct = null;
  let tokensLeft = '';
  let resetDate = '';
  let planName = 'Free plan';

  // 1) Try structured JSON fields if captured from fetchSubscriptionAction
  if (jsonObj && typeof jsonObj === 'object') {
    const flat = JSON.stringify(jsonObj);
    const planM = flat.match(/"(?:planName|tier|plan)"\s*:\s*"([^"]+)"/i);
    if (planM) planName = planM[1];
    const fp = flat.match(/"(?:usedPercent|usagePercent|percentUsed|weeklyPercent)"\s*:\s*([0-9.]+)/i);
    if (fp) freePct = Math.min(100, Math.max(0, Number(fp[1])));
    const ap = flat.match(/"(?:additionalPercent|extraPercent|bonusUsedPercent)"\s*:\s*([0-9.]+)/i);
    if (ap) addPct = Math.min(100, Math.max(0, Number(ap[1])));
    const tl = flat.match(/"(?:tokensRemaining|remainingTokens|additionalTokensLeft)"\s*:\s*([0-9]+)/i);
    if (tl) {
      const n = Number(tl[1]);
      tokensLeft = n >= 1e6 ? `${Math.round(n / 1e6)}M tokens left` : `${n.toLocaleString()} tokens left`;
    }
    const rs = flat.match(/"(?:resetDate|resetsAt|weeklyResetAt)"\s*:\s*"([^"]+)"/i);
    if (rs) resetDate = rs[1].slice(0, 20);
  }

  // 2) Parse rendered Settings/Usage dialog text (EN + VI)
  const freeM = text.match(/(free\s*plan|plus\s*plan|pro\s*plan|gói\s*miễn\s*phí|mức\s*sử\s*dụng)[\s\S]{0,120}?(?:đã\s*dùng|used)?\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
  if (freeM && freePct === null) {
    planName = freeM[1].replace(/\s+/g, ' ').trim();
    freePct = Math.min(100, Number(freeM[2]));
  }
  const addM = text.match(/(?:additional\s*tokens?|token\s*bổ\s*sung)[\s\S]{0,80}?(?:đã\s*dùng|used)?\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
  if (addM && addPct === null) {
    addPct = Math.min(100, Number(addM[1]));
  }
  const leftM = text.match(/(\d+(?:\.\d+)?\s*[KMB]?\s*tokens?\s*left|còn\s+[0-9.,]+\s*(?:tỷ|triệu|nghìn|[KMB])?\s*token)/i);
  if (leftM && !tokensLeft) tokensLeft = leftM[1].trim();

  const resetM = text.match(/(?:(?:weekly\s*limit\s*)?resets?\s*(?:on|at|in)|đặt\s*lại\s*(?:vào|sau))\s*([^\n\r]{2,32})/i);
  if (resetM && !resetDate) resetDate = resetM[1].trim();

  // Generic fallback "% used" / "Đã dùng X%"
  if (freePct === null) {
    const genM = text.match(/(?:(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|đã dùng)|(?:used|đã dùng)\s*(\d{1,3}(?:\.\d+)?)\s*%)/i);
    if (genM) freePct = Math.min(100, Number(genM[1] || genM[2]));
  }

  const explicitExhausted = /(reached your limit|out of credits|quota exceeded|daily limit reached|limit for the last 7 days has been reached|hết lượt|hết hạn mức)/i.test(text);

  // TRBADAI rule: if Free plan is 100% but Additional tokens are < 100%, track Additional %!
  let effectivePct = freePct ?? 0;
  let exhausted = explicitExhausted;
  if (freePct !== null && freePct >= 100 && addPct !== null && addPct < 100) {
    effectivePct = addPct;
    exhausted = false;
  } else if (freePct !== null && freePct >= 100 && (addPct === null || addPct >= 100)) {
    effectivePct = 100;
    exhausted = true;
  }

  const parts = [];
  if (freePct !== null) parts.push(`${planName}: ${freePct}% used`);
  if (addPct !== null) parts.push(`Additional tokens: ${addPct}% used${tokensLeft ? ` (${tokensLeft})` : ''}`);
  if (resetDate) parts.push(`Weekly limit resets on ${resetDate}`);
  const summary = parts.length ? parts.join(' · ') : (exhausted ? 'Hết hạn mức' : `${effectivePct}%`);

  return {
    found: freePct !== null || addPct !== null || explicitExhausted,
    quota_percent: Number(effectivePct.toFixed(1)),
    quota_reset: resetDate,
    quota_text: summary,
    quota_exhausted: exhausted,
  };
}

function generateRandomMailbox(domain = 'gndaihub.site') {
  const cleanDomain = String(domain || 'gndaihub.site').trim().replace(/^@+/, '').toLowerCase() || 'gndaihub.site';
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let local = '';
  for (let i = 0; i < 16; i += 1) {
    local += chars[Math.floor(Math.random() * chars.length)];
  }
  const email = `${local}@${cleanDomain}`;
  const mailbox_url = `https://${cleanDomain}/mailbox?email=${encodeURIComponent(email)}`;
  return { email, mailbox_url };
}

module.exports = {
  DEFAULT_APP_URL,
  DEFAULT_RATIOS,
  DEFAULT_TEMPLATES,
  DEFAULT_SELECTORS,
  DEFAULT_SETTINGS,
  APPROVE_LABEL_RE,
  isMuseOrigin,
  isAccountDetour,
  detourWhere,
  isOffMuse,
  loadSelectors,
  classifyReply,
  nudgeText,
  keyframeNeeded,
  applyTemplate,
  buildPromptForTask,
  parsePrompts,
  pairReferences,
  pickNextAccount,
  parseProxy,
  parseCookies,
  sanitizeFilename,
  parseBatchLoginLines,
  generateRandomMailbox,
  extractVerificationCodes,
  extractVerificationCode,
  summarizeSubscription,
};
