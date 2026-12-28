'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const appDir = path.join(__dirname, '..');
const museDir = path.join(appDir, 'components', 'muse-studio');
const devMuseDir = path.join(appDir, '..', 'components', 'muse-studio');

const logic = require(path.join(museDir, 'muse-logic'));
const { MuseStore } = require(path.join(museDir, 'store'));
const { MuseEngine } = require(path.join(museDir, 'engine'));
const { MuseBrowserDriver } = require(path.join(museDir, 'muse-driver'));
const { HmaManager, evaluateHmaLicense, detectHmaInstallation, translateHmaError } = require(path.join(museDir, 'hma-manager'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let seq = 0;
let passed = 0;
let failed = 0;
const failures = [];
const byGroup = {};

async function tc(group, name, fn) {
  seq += 1;
  const id = `TC-${String(seq).padStart(3, '0')}`;
  byGroup[group] = byGroup[group] || { pass: 0, fail: 0 };
  try {
    await fn();
    passed += 1;
    byGroup[group].pass += 1;
  } catch (err) {
    failed += 1;
    byGroup[group].fail += 1;
    failures.push({ id, group, name, err: err?.message || String(err) });
  }
}

async function main() {
  // ===== 1. parseProxy (26 cases) =====
  const validProxies = [
    ['1.2.3.4:8080', 'http', '1.2.3.4', 8080, '', ''],
    ['1.2.3.4:80:user:pass', 'http', '1.2.3.4', 80, 'user', 'pass'],
    ['user:pass@1.2.3.4:3128', 'http', '1.2.3.4', 3128, 'user', 'pass'],
    ['http://user:pass@1.2.3.4:8080', 'http', '1.2.3.4', 8080, 'user', 'pass'],
    ['https://proxy.example.com:443', 'https', 'proxy.example.com', 443, '', ''],
    ['socks5://127.0.0.1:1080', 'socks5', '127.0.0.1', 1080, '', ''],
    ['socks4://u:p@10.0.0.1:1081', 'socks4', '10.0.0.1', 1081, 'u', 'p'],
    ['SG-01|104.233.15.72:5795:abc:xyz', 'http', '104.233.15.72', 5795, 'abc', 'xyz'],
    ['US-02|socks5://foo:bar@198.51.100.1:9000', 'socks5', '198.51.100.1', 9000, 'foo', 'bar'],
    ['1.2.3.4:1', 'http', '1.2.3.4', 1, '', ''],
    ['1.2.3.4:65535', 'http', '1.2.3.4', 65535, '', ''],
    ['u%40mail:p%3Aw@1.2.3.4:8000', 'http', '1.2.3.4', 8000, 'u@mail', 'p:w'],
    ['onlyuser@1.2.3.4:8888', 'http', '1.2.3.4', 8888, 'onlyuser', ''],
    ['HTTP://1.2.3.4:8080', 'http', '1.2.3.4', 8080, '', ''],
    ['SOCKS5://1.2.3.4:1080', 'socks5', '1.2.3.4', 1080, '', ''],
    ['  1.2.3.4:8080  ', 'http', '1.2.3.4', 8080, '', ''],
  ];
  for (const [raw, scheme, host, port, u, p] of validProxies) {
    await tc('parseProxy', `valid: ${raw.trim()}`, () => {
      const r = logic.parseProxy(raw);
      assert.ok(r);
      assert.strictEqual(r.scheme, scheme);
      assert.strictEqual(r.host, host);
      assert.strictEqual(r.port, port);
      assert.strictEqual(r.username, u);
      assert.strictEqual(r.password, p);
    });
  }
  const invalidProxies = [
    '', '   ', '# comment', 'no-port', '1.2.3.4:0', '1.2.3.4:65536',
    '1.2.3.4:abc', ':8080', '1.2.3.4:8080:only3', 'a:b:c:d:e',
  ];
  for (const raw of invalidProxies) {
    await tc('parseProxy', `invalid: ${JSON.stringify(raw)}`, () => {
      assert.strictEqual(logic.parseProxy(raw), null);
    });
  }

  // ===== 2. parseCookies (12 cases) =====
  await tc('parseCookies', 'empty string', () => assert.deepStrictEqual(logic.parseCookies(''), []));
  await tc('parseCookies', 'JSON array basic', () => {
    const c = logic.parseCookies('[{"name":"a","value":"1","domain":".muse.ai"}]');
    assert.strictEqual(c.length, 1);
    assert.strictEqual(c[0].name, 'a');
  });
  await tc('parseCookies', 'JSON wrapped {cookies:[]}', () => {
    const c = logic.parseCookies('{"cookies":[{"name":"b","value":"2"}]}');
    assert.strictEqual(c.length, 1);
    assert.strictEqual(c[0].domain, '.meta.ai');
  });
  await tc('parseCookies', 'JSON ignores missing value', () => {
    const c = logic.parseCookies('[{"name":"x"}]');
    assert.strictEqual(c.length, 0);
  });
  await tc('parseCookies', 'JSON preserves expirationDate', () => {
    const c = logic.parseCookies('[{"name":"x","value":"y","expirationDate":1999999999}]');
    assert.strictEqual(c[0].expirationDate, 1999999999);
  });
  await tc('parseCookies', 'JSON preserves httpOnly & secure=false', () => {
    const c = logic.parseCookies('[{"name":"x","value":"y","httpOnly":true,"secure":false}]');
    assert.strictEqual(c[0].httpOnly, true);
    assert.strictEqual(c[0].secure, false);
  });
  await tc('parseCookies', 'Netscape basic row', () => {
    const c = logic.parseCookies('.meta.ai\tTRUE\t/\tTRUE\t1999999999\tcid\tval123');
    assert.strictEqual(c.length, 1);
    assert.strictEqual(c[0].httpOnly, false);
    assert.strictEqual(c[0].name, 'cid');
  });
  await tc('parseCookies', 'Netscape #HttpOnly_ row', () => {
    const c = logic.parseCookies('#HttpOnly_.muse.ai\tTRUE\t/\tTRUE\t0\tsid\tabc');
    assert.strictEqual(c.length, 1);
    assert.strictEqual(c[0].httpOnly, true);
    assert.strictEqual(c[0].expirationDate, undefined);
  });
  await tc('parseCookies', 'Netscape skips comments & short lines', () => {
    const c = logic.parseCookies('# header\nshort\tline\n.muse.ai\tTRUE\t/\tFALSE\t0\tk\tv');
    assert.strictEqual(c.length, 1);
    assert.strictEqual(c[0].secure, false);
  });
  await tc('parseCookies', 'JSON invalid throws', () => {
    assert.throws(() => logic.parseCookies('[bad json'));
  });
  await tc('parseCookies', 'whitespace only', () => assert.deepStrictEqual(logic.parseCookies('  \n\t '), []));
  await tc('parseCookies', 'CRLF Netscape', () => {
    const c = logic.parseCookies('.a.com\tTRUE\t/\tTRUE\t0\ta\t1\r\n.b.com\tTRUE\t/\tTRUE\t0\tb\t2');
    assert.strictEqual(c.length, 2);
  });

  // ===== 3. parsePrompts & pairReferences (16 cases) =====
  await tc('prompts', 'newline split', () => assert.deepStrictEqual(logic.parsePrompts('a\nb\n\nc'), ['a', 'b', 'c']));
  await tc('prompts', 'CRLF split', () => assert.deepStrictEqual(logic.parsePrompts('a\r\nb\r\n'), ['a', 'b']));
  await tc('prompts', 'custom separator ---', () => assert.deepStrictEqual(logic.parsePrompts('p1\nline2---p2---  ', '---'), ['p1\nline2', 'p2']));
  await tc('prompts', 'empty input', () => assert.deepStrictEqual(logic.parsePrompts(''), []));
  await tc('prompts', 'whitespace trimmed', () => assert.deepStrictEqual(logic.parsePrompts('  hi  \n  bye  '), ['hi', 'bye']));
  await tc('pairRefs', 'no refs returns empty arrays', () => assert.deepStrictEqual(logic.pairReferences(['a', 'b'], []), [[], []]));
  await tc('pairRefs', 'pair 1-to-1 exact', () => assert.deepStrictEqual(logic.pairReferences(['a', 'b'], ['1.png', '2.png'], 'pair'), [['1.png'], ['2.png']]));
  await tc('pairRefs', 'pair fewer refs than prompts', () => assert.deepStrictEqual(logic.pairReferences(['a', 'b', 'c'], ['1.png'], 'pair'), [['1.png'], [], []]));
  await tc('pairRefs', 'shared gives all refs', () => assert.deepStrictEqual(logic.pairReferences(['a', 'b'], ['1.png', '2.png'], 'shared'), [['1.png', '2.png'], ['1.png', '2.png']]));
  await tc('pairRefs', 'named matches stem case-insensitive', () => assert.deepStrictEqual(logic.pairReferences(['Lion roars', 'Tiger sleeps'], ['C:\\r\\lion.png', 'C:\\r\\tiger.jpg'], 'named'), [['C:\\r\\lion.png'], ['C:\\r\\tiger.jpg']]));
  await tc('pairRefs', 'named matches filename with ext', () => assert.deepStrictEqual(logic.pairReferences(['use x1.png here'], ['x1.png'], 'named'), [['x1.png']]));
  await tc('pairRefs', 'named skips 1-char stems', () => assert.deepStrictEqual(logic.pairReferences(['a cat'], ['a.png'], 'named'), [[]]));
  await tc('pairRefs', 'default mode is pair', () => assert.deepStrictEqual(logic.pairReferences(['p1', 'p2'], ['f1.png']), [['f1.png'], []]));
  await tc('pairRefs', 'filters falsy refs', () => assert.deepStrictEqual(logic.pairReferences(['p1'], ['', null, 'f1.png'], 'shared'), [['f1.png']]));
  await tc('pairRefs', 'empty prompts', () => assert.deepStrictEqual(logic.pairReferences([], ['f1.png']), []));
  await tc('pairRefs', 'shared creates independent copies', () => {
    const out = logic.pairReferences(['a', 'b'], ['1.png'], 'shared');
    out[0].push('2.png');
    assert.deepStrictEqual(out[1], ['1.png']);
  });

  // ===== 4. classifyReply (36 cases — EN + VI) =====
  const replyMatrix = [
    ['You have reached your weekly video generation limit', 'weekly_limit'],
    ['The video limit for the last 7 days has been reached', 'weekly_limit'],
    ['7-day video generation limit hit', 'weekly_limit'],
    ['Hard video limit until next week', 'weekly_limit'],
    ['Đã đạt giới hạn video hàng tuần', 'weekly_limit'],
    ['Hết lượt tuần rồi', 'weekly_limit'],
    ['video_daily_budget_exhausted', 'daily_limit'],
    ['Daily video limit reached', 'daily_limit'],
    ['Come back tomorrow to generate more', 'daily_limit'],
    ['Please try again tomorrow', 'daily_limit'],
    ['Đã đạt giới hạn hàng ngày', 'daily_limit'],
    ['Hết lượt hôm nay, quay lại vào ngày mai', 'daily_limit'],
    ['Hourly video rate limit reached', 'quota'],
    ['Too many requests right now', 'quota'],
    ['Out of credits', 'quota'],
    ['Quota exceeded', 'quota'],
    ['Hết hạn mức sử dụng', 'quota'],
    ['Limit is still in effect until it resets', 'quota'],
    ['Video generation is not available in your country', 'unsupported'],
    ['This feature isn\'t available in this account\'s region', 'unsupported'],
    ['Chưa hỗ trợ tại khu vực này', 'unsupported'],
    ['I cannot generate that image due to safety guidelines', 'refusal'],
    ['I\'m sorry, I can\'t create violent content', 'refusal'],
    ['Blocked by content policy', 'refusal'],
    ['Nội dung vi phạm chính sách cộng đồng', 'refusal'],
    ['Xin lỗi tôi không thể tạo hình này', 'refusal'],
    ['Which style would you like me to use?', 'clarify'],
    ['Could you clarify the lighting?', 'clarify'],
    ['Bạn muốn chọn phong cách nào?', 'clarify'],
    ['I\'m generating your video now', 'working'],
    ['I\'ll send it when it\'s ready', 'working'],
    ['Đang tạo video cho bạn', 'working'],
    ['System was busy, please try again in a few minutes', 'busy'],
    ['Something went wrong while rendering', 'error'],
    ['', 'empty'],
    ['A scenic sunset over the lake.', 'text'],
  ];
  for (const [text, expected] of replyMatrix) {
    await tc('classifyReply', `${expected}: ${text.slice(0, 38)}`, () => {
      assert.strictEqual(logic.classifyReply(text), expected);
    });
  }

  // ===== 5. Origins & Detours (24 cases) =====
  const origins = [
    ['https://muse.ai/', true],
    ['https://www.muse.ai/chat/123', true],
    ['https://meta.ai/', true],
    ['https://www.meta.ai/', true],
    ['https://imagine.meta.ai/', true],
    ['http://muse.ai/', false],
    ['https://evil.com/', false],
    ['https://facebook.com/', false],
    ['not-a-url', false],
    ['', false],
  ];
  for (const [u, exp] of origins) {
    await tc('origin', `isMuseOrigin(${u || 'empty'})`, () => assert.strictEqual(logic.isMuseOrigin(u), exp));
  }
  const detours = [
    ['https://accountscenter.meta.com/', true, 'accounts_center'],
    ['https://accounts.meta.com/login', true, 'login'],
    ['https://www.facebook.com/checkpoint/123', true, 'checkpoint'],
    ['https://www.instagram.com/accounts/login/', true, 'login'],
    ['https://auth.meta.com/verify', true, 'checkpoint'],
    ['https://muse.ai/two_factor', true, 'checkpoint'],
    ['https://www.facebook.com/', true, 'social_sso'],
    ['https://muse.ai/', false, 'off_origin'],
    ['https://www.meta.ai/c/abc', false, 'off_origin'],
  ];
  for (const [u, isDet, where] of detours) {
    await tc('detour', `${u} -> ${isDet}/${where}`, () => {
      assert.strictEqual(logic.isAccountDetour(u), isDet);
      if (isDet) assert.strictEqual(logic.detourWhere(u), where);
    });
  }
  await tc('origin', 'isOffMuse about:blank', () => assert.strictEqual(logic.isOffMuse('about:blank'), true));
  await tc('origin', 'isOffMuse empty', () => assert.strictEqual(logic.isOffMuse(''), true));
  await tc('origin', 'isOffMuse muse.ai false', () => assert.strictEqual(logic.isOffMuse('https://muse.ai/'), false));
  await tc('origin', 'isOffMuse evil true', () => assert.strictEqual(logic.isOffMuse('https://evil.com/'), true));
  await tc('origin', 'custom configured origin', () => assert.strictEqual(logic.isMuseOrigin('https://sub.custom.ai/', 'https://custom.ai/'), true));

  // ===== 6. Templates, Nudge, Keyframe, Sanitize (20 cases) =====
  await tc('template', 'applyTemplate basic', () => assert.strictEqual(logic.applyTemplate('{count}x {ratio}: {prompt}', { count: 2, ratio: '9:16', prompt: ' cat ' }), '2x 9:16: cat'));
  await tc('template', 'buildPrompt image', () => assert.ok(logic.buildPromptForTask({ type: 'image', count: 3, ratio: '1:1', prompt: 'dog' }, {}).includes('3 image(s)')));
  await tc('template', 'buildPrompt image with refs', () => assert.ok(logic.buildPromptForTask({ type: 'image', count: 1, ratio: '16:9', prompt: 'x', refs: ['a.png'] }, {}).includes('reference image')));
  await tc('template', 'buildPrompt video', () => assert.ok(logic.buildPromptForTask({ type: 'video', ratio: '16:9', prompt: 'waves' }, {}).includes('video')));
  await tc('template', 'buildPrompt video with refs', () => assert.ok(logic.buildPromptForTask({ type: 'video', ratio: '9:16', prompt: 'run', refs: ['a.png'] }, {}).includes('Animate')));
  await tc('template', 'buildPrompt keyframe', () => assert.ok(logic.buildPromptForTask({ type: 'video', ratio: '16:9', prompt: 'scene' }, {}, 'keyframe').includes('keyframe')));
  await tc('template', 'buildPrompt keyframe_video', () => assert.ok(logic.buildPromptForTask({ type: 'video', ratio: '16:9', prompt: 'scene' }, {}, 'keyframe_video').includes('exact keyframe')));
  await tc('template', 'buildPrompt caps image count at 4', () => assert.ok(logic.buildPromptForTask({ type: 'image', count: 99, ratio: '1:1', prompt: 'x' }, {}).includes('4 image(s)')));
  await tc('nudge', 'refusal attempt 1', () => assert.ok(logic.nudgeText('refusal', 'video', '16:9', 1).includes('policy-compliant')));
  await tc('nudge', 'refusal attempt 2', () => assert.ok(logic.nudgeText('refusal', 'image', '1:1', 2).includes('family-friendly')));
  await tc('nudge', 'clarify', () => assert.ok(logic.nudgeText('clarify', 'video', '9:16', 1).includes('9:16')));
  await tc('nudge', 'busy/error', () => assert.ok(logic.nudgeText('busy', 'video', '16:9', 1).includes('retry')));
  await tc('nudge', 'default text', () => assert.ok(logic.nudgeText('text', 'image', '4:3', 1).includes('image')));
  await tc('keyframe', 'off never triggers', () => assert.strictEqual(logic.keyframeNeeded('off', 5), false));
  await tc('keyframe', 'auto 1 ref false', () => assert.strictEqual(logic.keyframeNeeded('auto', 1), false));
  await tc('keyframe', 'auto 2 refs true', () => assert.strictEqual(logic.keyframeNeeded('auto', 2), true));
  await tc('keyframe', 'always 0 refs false', () => assert.strictEqual(logic.keyframeNeeded('always', 0), false));
  await tc('keyframe', 'always 1 ref true', () => assert.strictEqual(logic.keyframeNeeded('always', 1), true));
  await tc('sanitize', 'removes invalid Windows chars', () => assert.strictEqual(logic.sanitizeFilename('a<b>c:d/e\\f|g?h*i'), 'a_b_c_d_e_f_g_h_i'));
  await tc('sanitize', 'empty fallback', () => assert.strictEqual(logic.sanitizeFilename('', 'fb'), 'fb'));

  // ===== 7. Batch Login, OTP, Subscription Summary (20 cases) =====
  await tc('batchLogin', 'pipe format', () => {
    const out = logic.parseBatchLoginLines('a@b.com | https://mail.test/box?email=a%40b.com');
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].email, 'a@b.com');
    assert.ok(out[0].mailbox_url.startsWith('https://'));
  });
  await tc('batchLogin', 'tab & semicolon formats', () => {
    const out = logic.parseBatchLoginLines('a@b.com\thttps://m.io/1\nb@c.com;https://m.io/2');
    assert.strictEqual(out.length, 2);
  });
  await tc('batchLogin', 'dedupes case-insensitive', () => {
    const out = logic.parseBatchLoginLines('A@b.com\na@b.com');
    assert.strictEqual(out.length, 1);
  });
  await tc('batchLogin', 'skips invalid & comments', () => {
    const out = logic.parseBatchLoginLines('# note\nnot-an-email\nvalid@ok.com');
    assert.strictEqual(out.length, 1);
  });
  await tc('batchLogin', 'drops javascript: mailbox URL', () => {
    const out = logic.parseBatchLoginLines('u@ok.com | javascript:alert(1)');
    assert.strictEqual(out[0].mailbox_url, '');
  });
  await tc('otp', 'prefers code after OTP keyword', () => assert.strictEqual(logic.extractVerificationCode('123456 random text. Your verification code is 789012'), '789012'));
  await tc('otp', 'ignores years 19xx/20xx', () => assert.strictEqual(logic.extractVerificationCode('Copyright 2026 Meta. Code: 654321'), '654321'));
  await tc('otp', 'supports ignoreCodes set', () => assert.strictEqual(logic.extractVerificationCode('OTP 111111 and OTP 222222', new Set(['111111'])), '222222'));
  await tc('otp', 'supports 8-digit Meta code', () => assert.strictEqual(logic.extractVerificationCode('Security code: 12345678'), '12345678'));
  await tc('otp', 'strips script/style HTML', () => assert.strictEqual(logic.extractVerificationCode('<style>.a{width:123456}</style><script>var x=654321</script>Your code 987654'), '987654'));
  await tc('otp', 'Vietnamese OTP label', () => assert.strictEqual(logic.extractVerificationCode('Mã xác nhận của bạn là 445566'), '445566'));
  await tc('otp', 'empty returns empty', () => assert.strictEqual(logic.extractVerificationCode('no digits here'), ''));
  await tc('quota', 'Free plan 50% used', () => {
    const s = logic.summarizeSubscription('Free plan: 50% used');
    assert.strictEqual(s.found, true);
    assert.strictEqual(s.quota_percent, 50);
    assert.strictEqual(s.quota_exhausted, false);
  });
  await tc('quota', 'Free 100% + Additional 20% stays usable', () => {
    const s = logic.summarizeSubscription('Free plan: 100% used. Additional tokens: 20% used (5M tokens left)');
    assert.strictEqual(s.quota_percent, 20);
    assert.strictEqual(s.quota_exhausted, false);
  });
  await tc('quota', 'Free 100% no additional is exhausted', () => {
    const s = logic.summarizeSubscription('Free plan: 100% used');
    assert.strictEqual(s.quota_percent, 100);
    assert.strictEqual(s.quota_exhausted, true);
  });
  await tc('quota', 'Vietnamese Đã dùng 80%', () => {
    const s = logic.summarizeSubscription('Đã dùng 80%');
    assert.strictEqual(s.quota_percent, 80);
  });
  await tc('quota', 'JSON payload parsing', () => {
    const s = logic.summarizeSubscription('', { planName: 'Plus', usedPercent: 40, additionalPercent: 10, tokensRemaining: 2000000 });
    assert.strictEqual(s.quota_percent, 40);
    assert.ok(s.quota_text.includes('Plus'));
  });
  await tc('quota', 'reset date extraction', () => {
    const s = logic.summarizeSubscription('Free plan: 10% used. Weekly limit resets on Jan 5, 2027');
    assert.ok(s.quota_reset.includes('Jan 5'));
  });
  await tc('selectors', 'loadSelectors merges override JSON', () => {
    const sel = logic.loadSelectors('{"composer":"#my-box"}');
    assert.strictEqual(sel.composer, '#my-box');
    assert.ok(sel.sendButton.length > 0);
  });
  await tc('selectors', 'loadSelectors ignores bad JSON', () => {
    const sel = logic.loadSelectors('{bad');
    assert.strictEqual(sel.composer, logic.DEFAULT_SELECTORS.composer);
  });

  // ===== 8. pickNextAccount & Anti-Rapid-Fire Scheduler (18 cases) =====
  const baseAcc = (id, stt, extra = {}) => ({
    id, stt, enabled: true, proxy_id: `p_${id}`, cookie_status: 'ok', cookie_count: 5,
    quota_percent: 0, quota_exhausted: false, threads: 1, ...extra,
  });
  await tc('scheduler', 'rotate picks after cursor', () => {
    const r = logic.pickNextAccount({ accounts: [baseAcc('a', 1), baseAcc('b', 2)], cursor: 1 });
    assert.strictEqual(r.account.id, 'b');
  });
  await tc('scheduler', 'rotate wraps around', () => {
    const r = logic.pickNextAccount({ accounts: [baseAcc('a', 1), baseAcc('b', 2)], cursor: 2 });
    assert.strictEqual(r.account.id, 'a');
  });
  await tc('scheduler', 'sequential always picks lowest STT', () => {
    const r = logic.pickNextAccount({ accounts: [baseAcc('a', 1), baseAcc('b', 2)], mode: 'sequential', cursor: 1 });
    assert.strictEqual(r.account.id, 'a');
  });
  await tc('scheduler', 'skips disabled', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1, { enabled: false })] }).account, null);
  });
  await tc('scheduler', 'skips checkpointed', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1, { cookie_status: 'checkpoint' })] }).account, null);
  });
  await tc('scheduler', 'skips logged_out', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1, { cookie_status: 'logged_out' })] }).account, null);
  });
  await tc('scheduler', 'skips invalid', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1, { cookie_status: 'invalid' })] }).account, null);
  });
  await tc('scheduler', 'skips unknown with 0 cookies', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1, { cookie_status: 'unknown', cookie_count: 0 })] }).account, null);
  });
  await tc('scheduler', 'skips quota_exhausted', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1, { quota_exhausted: true })] }).account, null);
  });
  await tc('scheduler', 'skips quota >= stop%', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1, { quota_percent: 95 })], quotaStopPercent: 95 }).account, null);
  });
  await tc('scheduler', 'skips active cooldown_until', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1, { cooldown_until: new Date(Date.now() + 60000).toISOString() })] }).account, null);
  });
  await tc('scheduler', 'allows expired cooldown_until', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1, { cooldown_until: new Date(Date.now() - 1000).toISOString() })] }).account.id, 'a');
  });
  await tc('scheduler', 'skips video_cooldown_until for video only', () => {
    const acc = baseAcc('a', 1, { video_cooldown_until: new Date(Date.now() + 60000).toISOString() });
    assert.strictEqual(logic.pickNextAccount({ accounts: [acc], taskType: 'video' }).account, null);
    assert.strictEqual(logic.pickNextAccount({ accounts: [acc], taskType: 'image' }).account.id, 'a');
  });
  await tc('scheduler', 'requireProxy=true skips unproxied', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1, { proxy_id: null })], requireProxy: true }).account, null);
  });
  await tc('scheduler', 'requireProxy=false allows unproxied (HMA)', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1, { proxy_id: null })], requireProxy: false }).account.id, 'a');
  });
  await tc('scheduler', 'blocks concurrent video on same account', () => {
    assert.strictEqual(logic.pickNextAccount({ accounts: [baseAcc('a', 1)], runningByAccount: { a: 1 }, taskType: 'video' }).account, null);
  });
  await tc('scheduler', 'enforces anti-rapid-fire minAccountGapMs', () => {
    const now = Date.now();
    const r = logic.pickNextAccount({
      accounts: [baseAcc('a', 1), baseAcc('b', 2)],
      lastActivityByAccount: { a: now - 3000, b: now - 30000 },
      minAccountGapMs: 25000,
    });
    assert.strictEqual(r.account.id, 'b');
  });
  await tc('scheduler', 'prefers idle proxy IP spread', () => {
    const a1 = baseAcc('a1', 1, { proxy_id: 'shared', threads: 2 });
    const a2 = baseAcc('a2', 2, { proxy_id: 'shared', threads: 2 });
    const a3 = baseAcc('a3', 3, { proxy_id: 'free_px', threads: 2 });
    const r = logic.pickNextAccount({ accounts: [a1, a2, a3], runningByAccount: { a1: 1 }, taskType: 'image' });
    assert.strictEqual(r.account.id, 'a3');
  });

  // ===== 9. HMA License & Error Translation (14 cases) =====
  await tc('hma', 'evaluateHmaLicense null', () => assert.strictEqual(evaluateHmaLicense(null).licenseValid, false));
  await tc('hma', 'evaluateHmaLicense noSubscription', () => assert.strictEqual(evaluateHmaLicense({ status: 'noSubscription' }).licenseValid, false));
  await tc('hma', 'evaluateHmaLicense expired string', () => assert.strictEqual(evaluateHmaLicense({ status: 'expired' }).licenseValid, false));
  await tc('hma', 'evaluateHmaLicense expired timestamp', () => assert.strictEqual(evaluateHmaLicense({ status: 'valid', expirationTimestamp: 1000 }).licenseValid, false));
  await tc('hma', 'evaluateHmaLicense valid ms timestamp', () => assert.strictEqual(evaluateHmaLicense({ status: 'valid', expirationTimestamp: Date.now() + 86400000 }).licenseValid, true));
  await tc('hma', 'evaluateHmaLicense valid sec timestamp', () => assert.strictEqual(evaluateHmaLicense({ status: 'valid', expirationTimestamp: Math.floor((Date.now() + 86400000) / 1000) }).licenseValid, true));
  await tc('hma', 'maskWalletKey 3-part', () => assert.strictEqual(evaluateHmaLicense({ status: 'valid', walletKey: '3X2PG3-LHRD5J-4J4KTE' }).walletKeyMasked, '3X2PG3-****-4J4KTE'));
  await tc('hma', 'maskWalletKey short', () => assert.strictEqual(evaluateHmaLicense({ status: 'valid', walletKey: 'ABCDEF' }).walletKeyMasked, 'AB****EF'));
  await tc('hma', 'translateHmaError none', () => assert.strictEqual(translateHmaError('none'), ''));
  await tc('hma', 'translateHmaError deviceLimit', () => assert.ok(translateHmaError('licenseDeviceLimitReached').includes('giới hạn thiết bị')));
  await tc('hma', 'translateHmaError vpnSvc', () => assert.ok(translateHmaError('vpnSvcNotRunning').includes('VpnSvc')));
  await tc('hma', 'translateHmaError dataLimit', () => assert.ok(translateHmaError('dataLimitReached').includes('dung lượng')));
  await tc('hma', 'translateHmaError noInternet', () => assert.ok(translateHmaError('noInternetConnection').includes('mất kết nối')));
  await tc('hma', 'detectHmaInstallation returns shape', () => {
    const inst = detectHmaInstallation();
    assert.strictEqual(typeof inst.installed, 'boolean');
    assert.strictEqual(typeof inst.nmExe, 'string');
  });

  // ===== 10. Store + Proxy + Checkpoint + Delete + Backfill (20 cases) =====
  const tmpStore = fs.mkdtempSync(path.join(os.tmpdir(), 'suite200-store-'));
  try {
    const store = new MuseStore(tmpStore, { hmaInstalled: true, hmaLicensed: true });
    await tc('store', 'default project exists', () => assert.ok(store.listProjects().length >= 1));
    await tc('store', 'create & rename project', () => {
      const p = store.createProject('Alpha');
      assert.strictEqual(store.renameProject(p.id, 'Beta').name, 'Beta');
    });
    await tc('store', 'default HMA settings enabled & CA', () => {
      const s = store.getSettings();
      assert.strictEqual(s.hma_fallback_enabled, true);
      assert.strictEqual(s.hma_country, 'ca');
      assert.strictEqual(s.hma_auto_disconnect, true);
      assert.strictEqual(s.nudge_count, 0);
      assert.ok(s.video_timeout >= 420);
      assert.ok(s.min_account_gap_seconds >= 25);
    });
    await tc('store', 'updateSettings ignores unknown keys', () => {
      const s = store.updateSettings({ __evil__: 123 });
      assert.strictEqual(s.__evil__, undefined);
    });
    await tc('store', 'updateSettings forces https app_url', () => {
      const s = store.updateSettings({ app_url: 'http://bad.example' });
      assert.ok(s.app_url.startsWith('https://'));
    });
    await tc('store', 'addProxy rejects duplicate host:port', () => {
      const p1 = store.addProxy(logic.parseProxy('10.0.0.1:8080'));
      assert.ok(p1);
      assert.strictEqual(store.addProxy(logic.parseProxy('10.0.0.1:8080')), null);
    });
    await tc('store', 'computeProxyHealth dead = 0', () => assert.strictEqual(store.computeProxyHealth({ status: 'dead' }), 0));
    await tc('store', 'computeProxyHealth high latency lowers score', () => {
      assert.ok(store.computeProxyHealth({ status: 'ok', latency_ms: 4000 }) < store.computeProxyHealth({ status: 'ok', latency_ms: 200 }));
    });
    await tc('store', 'strict cap 2/proxy with HMA available', () => {
      const px = store.listProxies()[0];
      store.updateProxy(px.id, { status: 'ok' });
      for (let i = 1; i <= 5; i += 1) {
        const a = store.addAccount({ name: `S${i}`, email: `s${i}@t.com` });
        store.updateAccount(a.id, { cookie_status: 'ok', cookie_count: 5 });
      }
      assert.strictEqual(store.listAccounts().filter((a) => a.proxy_id === px.id).length, 2);
      assert.strictEqual(store.listAccounts().filter((a) => a.proxy_id === null).length, 3);
    });
    await tc('store', 'duplicate email returns duplicate flag', () => {
      const r = store.addAccount({ email: 'S1@T.COM' });
      assert.strictEqual(r.duplicate, true);
    });
    await tc('store', 'autoAssignProxies un-piles 5->2(+3 HMA)', () => {
      const px = store.listProxies()[0];
      for (const a of store.listAccounts()) store.updateAccount(a.id, { proxy_id: px.id });
      const res = store.autoAssignProxies();
      assert.strictEqual(res.assigned, 2);
      assert.strictEqual(res.hmaFallbackCount, 3);
    });
    await tc('store', 'checkpoint 1 releases slot & backfills', () => {
      const px = store.listProxies()[0];
      const onPx = store.listAccounts().filter((a) => a.proxy_id === px.id);
      const cp = store.markAccountCheckpointed(onPx[0].id, 'cp1');
      assert.strictEqual(cp.proxyQuarantined, false);
      assert.strictEqual(store.getAccount(onPx[0].id).proxy_id, null);
      assert.strictEqual(store.listAccounts().filter((a) => a.proxy_id === px.id).length, 2);
    });
    await tc('store', 'deleteAccount releases slot & backfills', () => {
      const px = store.listProxies()[0];
      const onPx = store.listAccounts().filter((a) => a.proxy_id === px.id);
      store.deleteAccount(onPx[0].id);
      assert.strictEqual(store.getAccount(onPx[0].id), null);
      assert.strictEqual(store.listAccounts().filter((a) => a.proxy_id === px.id).length, 2);
    });
    await tc('store', 'checkpoint 2 on same proxy quarantines & evacuates', () => {
      const px = store.listProxies()[0];
      const onPx = store.listAccounts().filter((a) => a.proxy_id === px.id);
      const cp = store.markAccountCheckpointed(onPx[0].id, 'cp2');
      assert.strictEqual(cp.proxyQuarantined, true);
      assert.strictEqual(store.getProxy(px.id).status, 'cooldown');
      assert.strictEqual(store.listAccounts().filter((a) => a.proxy_id === px.id).length, 0);
    });
    await tc('store', 'deleteProxy clears proxy_id on bound accounts', () => {
      const px2 = store.addProxy(logic.parseProxy('10.0.0.2:8080'));
      const acc = store.listAccounts().find((a) => a.cookie_status === 'ok');
      store.updateAccount(acc.id, { proxy_id: px2.id });
      store.deleteProxy(px2.id);
      assert.strictEqual(store.getAccount(acc.id).proxy_id, null);
    });
    await tc('store', 'addTasks & renumberProject', () => {
      const pid = store.listProjects()[0].id;
      const added = store.addTasks([{ project_id: pid, prompt: 'a' }, { project_id: pid, prompt: 'b' }, { project_id: pid, prompt: 'c' }]);
      store.deleteTasks([added[1].id]);
      const list = store.renumberProject(pid);
      assert.deepStrictEqual(list.map((t) => t.stt), [1, 2]);
    });
    await tc('store', 'recordThread stores entry', () => {
      store.recordThread(1, 'https://muse.ai/t/1', 'acc_1');
      assert.ok(store.data.task_threads.length >= 1);
    });
    await tc('store', 'addMerge prepends newest', () => {
      const m1 = store.addMerge({ project_id: 1, name: 'm1.mp4' });
      const m2 = store.addMerge({ project_id: 1, name: 'm2.mp4' });
      assert.strictEqual(store.listMerges(1)[0].id, m2.id);
      assert.ok(m1.id < m2.id);
    });
    await tc('store', 'no-HMA mode balances across proxies without breaking', () => {
      const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'suite200-nohma-'));
      try {
        const s2 = new MuseStore(d2, { hmaInstalled: false, hmaLicensed: false });
        assert.throws(() => s2.addAccount({ email: 'zero@t.com' }));
        const pa = s2.addProxy(logic.parseProxy('10.1.0.1:8080'));
        const pb = s2.addProxy(logic.parseProxy('10.1.0.2:8080'));
        s2.updateProxy(pa.id, { status: 'ok' });
        s2.updateProxy(pb.id, { status: 'ok' });
        const accs = [1, 2, 3, 4, 5].map((i) => s2.addAccount({ email: `n${i}@t.com` }));
        assert.strictEqual(accs.filter((a) => !a.proxy_id).length, 0);
      } finally {
        fs.rmSync(d2, { recursive: true, force: true });
      }
    });
    await tc('store', 'driver console_logs API works offline', async () => {
      const drv = new MuseBrowserDriver({ store, log: () => {} });
      drv._consoleLogsByAccount.set('acc_x', [{ ts: 't', slotId: 's1', level: 'error', message: 'boom', sourceId: 'x', line: 10 }]);
      const res = await drv.browserControl({ id: 'acc_x' }, { action: 'console_logs', limit: 10 });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.logs.length, 1);
      assert.strictEqual(res.logs[0].message, 'boom');
      await drv.browserControl({ id: 'acc_x' }, { action: 'clear_console' });
      assert.strictEqual(drv.getConsoleLogs('acc_x').length, 0);
    });
  } finally {
    fs.rmSync(tmpStore, { recursive: true, force: true });
  }

  // ===== 11. Engine HMA Lifecycle, Device-Limit & Wave Switching (12 cases) =====
  await tc('engine', 'licenseDeviceLimitReached auto-disables & key swap recovers', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite200-lim-'));
    try {
      let key = 'K1-AAA-BBB';
      let limited = true;
      const rpc = async (msgs) => (Array.isArray(msgs) ? msgs : [msgs]).map((m) => {
        if (m.action === 'GetState') return { action: 'GetState', data: { installed: true, vpnStatus: 'disconnected', lastError: { code: 'none' }, licenseInfo: { status: 'valid', walletKey: key, expirationTimestamp: Date.now() + 86400000 } } };
        if (m.action === 'Connect') return limited ? { action: 'Vpn_OnErrorOccurred_SvcNm', data: { code: 'licenseDeviceLimitReached' } } : { action: 'Vpn_OnStateChanged_SvcNm', data: { data: { vpnStatus: 'connected' } } };
        return { action: m.action, data: null };
      });
      const st = new MuseStore(tmp, { hmaInstalled: true });
      const eng = new MuseEngine(st);
      clearInterval(eng._loopTimer); clearInterval(eng._hmaWatchTimer);
      eng.hma = new HmaManager({ log: () => {}, rpcImpl: rpc });
      assert.strictEqual((await eng.hma.connectCanada({ settleMs: 1 })).ok, false);
      const r1 = await eng.reconcileHmaAvailability({ retries: 1 });
      assert.strictEqual(r1.usable, false);
      assert.strictEqual(st.getSettings().hma_fallback_enabled, false);
      key = 'K2-CCC-DDD'; limited = false;
      assert.strictEqual((await eng.reconcileHmaAvailability({ retries: 1 })).usable, true);
      eng.shutdown();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await tc('engine', 'dataLimitReached auto-disables', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite200-dl-'));
    try {
      const rpc = async () => [{ action: 'GetState', data: { installed: true, vpnStatus: 'disconnected', lastError: { code: 'dataLimitReached' }, licenseInfo: { status: 'valid', expirationTimestamp: Date.now() + 86400000 } } }];
      const st = new MuseStore(tmp, { hmaInstalled: true });
      const eng = new MuseEngine(st);
      clearInterval(eng._loopTimer); clearInterval(eng._hmaWatchTimer);
      eng.hma = new HmaManager({ log: () => {}, rpcImpl: rpc });
      const rec = await eng.reconcileHmaAvailability({ retries: 1 });
      assert.strictEqual(rec.usable, false);
      assert.strictEqual(rec.autoDisabledNow, true);
      eng.shutdown();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await tc('engine', 'onboarding asks once only & persists false choice', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite200-ob-'));
    try {
      const rpc = async () => [{ action: 'GetState', data: { installed: true, vpnStatus: 'disconnected', lastError: { code: 'none' }, licenseInfo: { status: 'valid', expirationTimestamp: Date.now() + 86400000 } } }];
      const st = new MuseStore(tmp, { hmaInstalled: true });
      const eng = new MuseEngine(st);
      clearInterval(eng._loopTimer); clearInterval(eng._hmaWatchTimer);
      eng.hma = new HmaManager({ log: () => {}, rpcImpl: rpc });
      assert.strictEqual((await eng.reconcileHmaAvailability({ retries: 1 })).shouldPromptOnboarding, true);
      await eng.submitHmaOnboarding({ enabled: false });
      const again = await eng.reconcileHmaAvailability({ retries: 1 });
      assert.strictEqual(again.shouldPromptOnboarding, false);
      assert.strictEqual(st.getSettings().hma_fallback_enabled, false);
      eng.shutdown();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await tc('engine', 'uninstalling HMA auto-disables fallback', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite200-un-'));
    try {
      const st = new MuseStore(tmp, { hmaInstalled: false });
      const eng = new MuseEngine(st);
      clearInterval(eng._loopTimer); clearInterval(eng._hmaWatchTimer);
      eng.hma = new HmaManager({ log: () => {}, rpcImpl: async () => [{ action: 'GetState', data: { installed: false } }] });
      const rec = await eng.reconcileHmaAvailability({ retries: 1 });
      assert.strictEqual(rec.autoDisabledNow, true);
      assert.strictEqual(st.getSettings().hma_fallback_enabled, false);
      eng.shutdown();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await tc('engine', 'wave switching DISCONNECT -> Proxy -> CONNECT -> DISCONNECT', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite200-wv-'));
    try {
      const st = new MuseStore(tmp, { hmaInstalled: true, hmaLicensed: true });
      st.updateSettings({ max_accounts_per_proxy: 1, delay_between_tasks: 0, min_account_gap_seconds: 0, total_threads: 4, concurrent_accounts: 4, supabase_required: false });
      const p1 = st.addProxy(logic.parseProxy('198.51.100.3:8080:u:p'));
      st.updateProxy(p1.id, { status: 'ok' });
      const aP = st.updateAccount(st.addAccount({ name: 'P', email: 'p@e.com' }).id, { cookie_status: 'ok', cookie_count: 5 });
      st.updateAccount(st.addAccount({ name: 'H', email: 'h@e.com' }).id, { cookie_status: 'ok', cookie_count: 5 });
      const vpn = { connected: true, log: [] };
      const rpc = async (msgs) => (Array.isArray(msgs) ? msgs : [msgs]).map((m) => {
        if (m.action === 'GetState') return { action: 'GetState', data: { installed: true, vpnStatus: vpn.connected ? 'connected' : 'disconnected', activeGateway: vpn.connected ? { id: 'CA-ON-TORONTO', country: { id: 'ca' } } : null, publicIpInfo: { current: { ip: vpn.connected ? '149.88.1.2' : '1.1.1.1', country: { id: vpn.connected ? 'ca' : 'vn' } }, original: { ip: '1.1.1.1', country: { id: 'vn' } } }, lastError: { code: 'none' }, licenseInfo: { status: 'valid', expirationTimestamp: Date.now() + 86400000 } } };
        if (m.action === 'Connect') { vpn.connected = true; vpn.log.push('CONNECT'); return { action: 'Vpn_OnStateChanged_SvcNm', data: { data: { vpnStatus: 'connected' } } }; }
        if (m.action === 'Disconnect' || m.action === 'Vpn_Disconnect_NmSvc') { if (vpn.connected) { vpn.connected = false; vpn.log.push('DISCONNECT'); } return { action: 'Vpn_OnStateChanged_SvcNm', data: { data: { vpnStatus: 'disconnected' } } }; }
        return { action: m.action, data: null };
      });
      const eng = new MuseEngine(st);
      clearInterval(eng._loopTimer); clearInterval(eng._hmaWatchTimer);
      eng.hma = new HmaManager({ log: () => {}, rpcImpl: rpc });
      const oc = eng.hma.connectCanada.bind(eng.hma);
      const od = eng.hma.ensureDisconnected.bind(eng.hma);
      eng.hma.connectCanada = (o = {}) => oc({ ...o, settleMs: 5 });
      eng.hma.ensureDisconnected = (o = {}) => od({ ...o, settleMs: 5 });
      eng.driver.generateOnce = async ({ account, task }) => {
        await eng.prepareNetworkForAccount(account);
        await sleep(50);
        if (account.id === aP.id) st.updateAccount(aP.id, { quota_exhausted: true });
        return { outputs: [{ type: 'image', path: path.join(tmp, `${task.id}.png`), bytes: 1 }] };
      };
      const [t1, t2] = st.addTasks([{ prompt: '1', type: 'video' }, { prompt: '2', type: 'image' }]);
      eng.queue.push(t1.id, t2.id);
      await eng._dispatch(); assert.strictEqual(vpn.connected, false);
      await sleep(100);
      await eng._dispatch(); assert.strictEqual(vpn.connected, true);
      await sleep(110);
      assert.strictEqual(vpn.connected, false);
      assert.deepStrictEqual(vpn.log, ['DISCONNECT', 'CONNECT', 'DISCONNECT']);
      eng.shutdown();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await tc('engine', 'getHmaSummary exposes required UI fields', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite200-sum-'));
    try {
      const eng = new MuseEngine(new MuseStore(tmp, { hmaInstalled: false }));
      clearInterval(eng._loopTimer); clearInterval(eng._hmaWatchTimer);
      const s = eng.getHmaSummary();
      for (const k of ['installed', 'usable', 'fallbackEnabled', 'shouldPromptOnboarding', 'autoDisconnect', 'netMode']) {
        assert.ok(k in s, `missing ${k}`);
      }
      eng.shutdown();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await tc('engine', 'testProxy skips when HMA running', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite200-tp-'));
    try {
      const st = new MuseStore(tmp, { hmaInstalled: true, hmaLicensed: true });
      const p = st.addProxy(logic.parseProxy('10.2.3.4:8080'));
      const eng = new MuseEngine(st);
      clearInterval(eng._loopTimer); clearInterval(eng._hmaWatchTimer);
      eng.running.set(999, { accountId: 'a', netMode: 'hma', aborted: false });
      const r = await eng.testProxy(p.id);
      assert.strictEqual(r.skipped, true);
      eng.running.clear();
      eng.shutdown();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await tc('engine', 'connectCanada fails closed when IP stays original', async () => {
    const rpc = async (msgs) => (Array.isArray(msgs) ? msgs : [msgs]).map((m) => {
      if (m.action === 'GetState') return { action: 'GetState', data: { installed: true, vpnStatus: 'connected', activeGateway: { id: 'CA-ON-TORONTO', country: { id: 'ca' } }, publicIpInfo: { current: { ip: '171.229.63.145', country: { id: 'vn' } }, original: { ip: '171.229.63.145', country: { id: 'vn' } } }, lastError: { code: 'none' }, licenseInfo: { status: 'valid', expirationTimestamp: Date.now() + 86400000 } } };
      return { action: m.action, data: null };
    });
    const hma = new HmaManager({ log: () => {}, rpcImpl: rpc });
    const r = await hma.connectCanada({ gatewayId: 'CA-QC-MONTREAL-ULT', settleMs: 1 });
    assert.strictEqual(r.ok, false);
    assert.ok(r.error.includes('chống lộ IP thật'));
  });

  await tc('engine', 'connectCanada fails when non-CA country connected', async () => {
    const rpc = async (msgs) => (Array.isArray(msgs) ? msgs : [msgs]).map((m) => {
      if (m.action === 'GetState') return { action: 'GetState', data: { installed: true, vpnStatus: 'connected', activeGateway: { id: 'US-NY-NYC', country: { id: 'us' } }, publicIpInfo: { current: { ip: '1.2.3.4', country: { id: 'us' } }, original: { ip: '171.229.63.145', country: { id: 'vn' } } }, lastError: { code: 'none' }, licenseInfo: { status: 'valid', expirationTimestamp: Date.now() + 86400000 } } };
      return { action: m.action, data: null };
    });
    const hma = new HmaManager({ log: () => {}, rpcImpl: rpc });
    const r = await hma.connectCanada({ settleMs: 1 });
    assert.strictEqual(r.ok, false);
    assert.ok(r.error.includes('nhầm quốc gia'));
  });

  await tc('engine', 'ensureDisconnected succeeds cleanly when already off', async () => {
    const rpc = async () => [{ action: 'GetState', data: { installed: true, vpnStatus: 'disconnected', lastError: { code: 'none' }, licenseInfo: { status: 'valid', expirationTimestamp: Date.now() + 86400000 } } }];
    const hma = new HmaManager({ log: () => {}, rpcImpl: rpc });
    const r = await hma.ensureDisconnected({ settleMs: 1 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.alreadyDisconnected, true);
  });

  await tc('engine', 'hmaAction rejects connect while Proxy task running', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite200-hp-'));
    try {
      const eng = new MuseEngine(new MuseStore(tmp, { hmaInstalled: true, hmaLicensed: true }));
      clearInterval(eng._loopTimer); clearInterval(eng._hmaWatchTimer);
      eng.running.set(1, { accountId: 'a', netMode: 'proxy', aborted: false });
      const r = await eng.hmaAction('connect');
      assert.strictEqual(r.ok, false);
      assert.ok(r.error.includes('Proxy'));
      eng.running.clear();
      eng.shutdown();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await tc('engine', 'hmaAction rejects unknown action', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite200-uk-'));
    try {
      const eng = new MuseEngine(new MuseStore(tmp, { hmaInstalled: false }));
      clearInterval(eng._loopTimer); clearInterval(eng._hmaWatchTimer);
      const r = await eng.hmaAction('bogus');
      assert.strictEqual(r.ok, false);
      eng.shutdown();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  // ===== 12. Static Syntax, UI, Launcher Regression & MCP Exposure (16 cases) =====
  const syntaxFiles = [
    'components/muse-studio/hma-manager.js',
    'components/muse-studio/muse-logic.js',
    'components/muse-studio/store.js',
    'components/muse-studio/muse-driver.js',
    'components/muse-studio/engine.js',
    'components/muse-studio/routes.js',
    'components/muse-studio/mcp-tools.js',
    'src/electron/component-manager.js',
    'src/electron/ui/renderer.js',
  ];
  for (const rel of syntaxFiles) {
    await tc('syntax', rel, () => execFileSync(process.execPath, ['--check', path.join(appDir, rel)]));
  }
  await tc('ui', 'light Donk Switch UI + inline JS compiles', () => {
    const html = fs.readFileSync(path.join(museDir, 'ui', 'index.html'), 'utf8');
    assert.ok(html.includes('--sidebar-bg: #f6f6f7'));
    assert.ok(html.includes('data-tab="hma"'));
    assert.ok(html.includes('data-tab="logs"'));
    assert.ok(html.includes('data-s="min_account_gap_seconds"'));
    assert.ok(html.includes('colspan="8" class="muted" style="text-align:center;padding:36px">Chưa có proxy'));
    const m = html.match(/<script>([\s\S]*?)<\/script>/i);
    assert.ok(m);
    new vm.Script(m[1], { filename: 'muse-ui.js' });
  });
  await tc('ui', 'REV launcher closeHmaModal keeps tabs hidden in launcher mode', () => {
    const js = fs.readFileSync(path.join(appDir, 'src', 'electron', 'ui', 'renderer.js'), 'utf8');
    const i = js.indexOf('const closeHmaModal');
    assert.ok(i >= 0);
    const blk = js.slice(i, i + 420);
    assert.ok(blk.includes("currentAppMode === 'launcher'"));
    assert.ok(blk.includes('if (!inLauncher)'));
  });
  await tc('ui', 'component-manager uses workspace.paths.componentsDir', () => {
    const js = fs.readFileSync(path.join(appDir, 'src', 'electron', 'component-manager.js'), 'utf8');
    assert.ok(!js.includes('path.join(workspace.componentsDir'));
    assert.ok(js.includes('path.join(workspace.paths.componentsDir, comp.dir)'));
  });
  await tc('mcp', 'muse_browser_control exposes console_logs & clear_console', () => {
    const js = fs.readFileSync(path.join(museDir, 'mcp-tools.js'), 'utf8');
    assert.ok(js.includes("'console_logs'"));
    assert.ok(js.includes("'clear_console'"));
    assert.ok(js.includes('muse_hma'));
  });
  await tc('driver', 'double-send & scope protections present in muse-driver.js', () => {
    const js = fs.readFileSync(path.join(museDir, 'muse-driver.js'), 'utf8');
    assert.ok(js.includes('preSendSnap'));
    assert.ok(js.includes('sawWorkingAck'));
    assert.ok(js.includes("win.webContents.on('console-message'"));
    assert.ok(js.includes('len < 50000'));
  });
  await tc('sync', 'dev & app muse-studio directories match', () => {
    for (const f of ['ui/index.html', 'hma-manager.js', 'engine.js', 'muse-driver.js', 'muse-logic.js', 'mcp-tools.js']) {
      const a = fs.readFileSync(path.join(museDir, f));
      const b = fs.readFileSync(path.join(devMuseDir, f));
      assert.ok(a.equals(b), `mismatch: ${f}`);
    }
  });
  await tc('driver', 'engine launches at most 1 task per tick', () => {
    const js = fs.readFileSync(path.join(museDir, 'engine.js'), 'utf8');
    assert.ok(js.includes('launchedThisTick < 1'));
  });

  // ===== 13. Live REV Browser HTTP API smoke (if running on 127.0.0.1:9334) =====
  const base = 'http://127.0.0.1:9334';
  let live = false;
  try {
    const r = await fetch(`${base}/api/muse/state`, { signal: AbortSignal.timeout(2500) });
    live = r.ok;
  } catch {}
  if (live) {
    await tc('live', 'GET /muse returns new light UI HTML', async () => {
      const html = await (await fetch(`${base}/muse`)).text();
      assert.ok(html.includes('--sidebar-bg: #f6f6f7'));
    });
    await tc('live', 'GET /api/muse/state returns accounts, proxies, hma', async () => {
      const d = await (await fetch(`${base}/api/muse/state`)).json();
      assert.strictEqual(d.ok, true);
      assert.ok(Array.isArray(d.accounts));
      assert.ok(Array.isArray(d.proxies));
      assert.ok(d.hma);
    });
    await tc('live', 'GET /api/muse/settings returns safe defaults', async () => {
      const d = await (await fetch(`${base}/api/muse/settings`)).json();
      assert.strictEqual(d.ok, true);
      assert.ok(typeof d.settings.hma_fallback_enabled === 'boolean');
    });
    await tc('live', 'GET /api/muse/proxies hides passwords', async () => {
      const d = await (await fetch(`${base}/api/muse/proxies`)).json();
      assert.strictEqual(d.ok, true);
      if (d.proxies.length) assert.strictEqual(d.proxies[0].password, undefined);
    });
    await tc('live', 'GET /api/components/status reports muse-studio installed', async () => {
      const d = await (await fetch(`${base}/api/components/status`)).json();
      assert.strictEqual(d.ok, true);
      const ms = (d.items || []).find((i) => i.id === 'muse-studio');
      assert.ok(ms && ms.installed);
    });
  } else {
    console.log('[INFO] REV Browser not running on 127.0.0.1:9334 — skipped live HTTP checks.');
  }

  console.log('\n=== GROUP SUMMARY ===');
  for (const [g, stat] of Object.entries(byGroup)) {
    console.log(`  ${g.padEnd(14)} ${stat.pass}/${stat.pass + stat.fail} PASS${stat.fail ? ` (${stat.fail} FAIL)` : ''}`);
  }
  console.log(`\nTOTAL: ${passed}/${seq} PASSED, ${failed} FAILED`);
  if (failures.length) {
    console.log('\nFAILURES:');
    for (const f of failures) console.log(`  ${f.id} [${f.group}] ${f.name}: ${f.err}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
