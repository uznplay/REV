(() => {
  if (window.__REV_GEMINI_BRIDGE_LOADED__) return;
  window.__REV_GEMINI_BRIDGE_LOADED__ = true;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function findComposer() {
    return (
      document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
      document.querySelector('.ql-editor[contenteditable="true"]') ||
      document.querySelector('div[role="textbox"][contenteditable="true"]') ||
      document.querySelector('[contenteditable="true"]')
    );
  }

  function findSendButton() {
    return (
      document.querySelector('button[aria-label*="Send" i]') ||
      document.querySelector('button[aria-label*="Gửi" i]') ||
      document.querySelector('button.send-button') ||
      document.querySelector('button[data-test-id="send-button"]')
    );
  }

  function isGenerating() {
    const busyMarkdown = document.querySelector('model-response .markdown[aria-busy="true"]');
    if (busyMarkdown) return true;
    const stopBtn =
      document.querySelector('button[aria-label*="Stop" i]') ||
      document.querySelector('button[aria-label*="Dừng" i]');
    return Boolean(stopBtn && stopBtn.offsetParent !== null);
  }

  function extractLastResponseText() {
    const responses = Array.from(document.querySelectorAll('model-response'));
    if (responses.length === 0) return '';
    const last = responses[responses.length - 1];
    const md = last.querySelector('.markdown') || last.querySelector('message-content') || last;
    const clone = md.cloneNode(true);
    clone.querySelectorAll('button, svg, mat-icon, .code-block-decoration').forEach((el) => el.remove());
    return (clone.innerText || clone.textContent || '').trim();
  }

  async function selectModelIfNeeded(model) {
    if (!model) return { switched: false, note: 'default' };
    const want = String(model).toLowerCase();
    const menuBtn = document.querySelector('[data-test-id="bard-mode-menu-button"]');
    if (!menuBtn) return { switched: false, note: 'menu-button-not-found' };

    const currentLabel = (menuBtn.innerText || '').toLowerCase();
    if (
      (want.includes('flash') && currentLabel.includes('flash')) ||
      (want.includes('pro') && currentLabel.includes('pro')) ||
      (want.includes('thinking') && currentLabel.includes('thinking'))
    ) {
      return { switched: false, note: `already-${currentLabel.trim()}` };
    }

    menuBtn.click();
    await sleep(350);
    const items = Array.from(document.querySelectorAll('[role="menuitemradio"], gem-menu-item'));
    const target = items.find((el) => {
      const txt = (el.innerText || '').toLowerCase();
      if (want.includes('thinking')) return txt.includes('thinking');
      if (want.includes('flash')) return txt.includes('flash');
      if (want.includes('pro')) return txt.includes('pro');
      return txt.includes(want);
    });
    if (target) {
      target.click();
      await sleep(250);
      return { switched: true, note: (target.innerText || '').trim() };
    }
    document.body.click();
    return { switched: false, note: 'option-not-found' };
  }

  async function startNewChatIfRequested(newChat) {
    if (!newChat) return;
    const newChatBtn =
      document.querySelector('a[href="/app"]') ||
      document.querySelector('button[aria-label*="New chat" i]') ||
      document.querySelector('button[aria-label*="Cuộc trò chuyện mới" i]');
    if (newChatBtn) {
      newChatBtn.click();
      await sleep(800);
    }
  }

  async function runPrompt({ prompt, model, newChat, timeoutMs = 120000 }) {
    await startNewChatIfRequested(newChat);

    const composer = findComposer();
    if (!composer) {
      throw new Error('Không tìm thấy ô nhập liệu Gemini. Hãy kiểm tra bạn đã đăng nhập gemini.google.com chưa.');
    }

    const modelInfo = await selectModelIfNeeded(model);
    const beforeCount = document.querySelectorAll('model-response').length;
    const beforeText = extractLastResponseText();

    composer.focus();
    // Clear existing draft
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);

    // Insert text via execCommand so Angular/Quill updates internal reactive state
    const inserted = document.execCommand('insertText', false, prompt);
    if (!inserted) {
      composer.textContent = prompt;
      composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: prompt, inputType: 'insertText' }));
    }

    await sleep(200);
    const sendBtn = findSendButton();
    if (sendBtn && !sendBtn.disabled) {
      sendBtn.click();
    } else {
      composer.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
      );
    }

    const deadline = Date.now() + timeoutMs;
    let sawStarted = false;
    let lastText = '';
    let stableTicks = 0;

    while (Date.now() < deadline) {
      await sleep(350);
      const count = document.querySelectorAll('model-response').length;
      const busy = isGenerating();
      const currentText = extractLastResponseText();

      if (count > beforeCount || busy || (currentText && currentText !== beforeText)) {
        sawStarted = true;
      }

      if (sawStarted && currentText) {
        if (currentText === lastText && !busy) {
          stableTicks += 1;
          if (stableTicks >= 3) {
            return {
              ok: true,
              text: currentText,
              modelInfo,
              responseCount: count,
            };
          }
        } else {
          stableTicks = 0;
          lastText = currentText;
        }
      }
    }

    if (lastText) {
      return { ok: true, text: lastText, partial: true, modelInfo };
    }
    throw new Error('Hết thời gian chờ câu trả lời từ Gemini Web.');
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'PING_GEMINI') {
      sendResponse({
        ok: true,
        url: location.href,
        hasComposer: Boolean(findComposer()),
        responseCount: document.querySelectorAll('model-response').length,
      });
      return true;
    }

    if (msg?.type === 'RUN_GEMINI_PROMPT') {
      runPrompt(msg)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }
  });

  // Auto-click "Luôn cho phép" / "Always allow" for Rev Agent Ide MCP confirmation prompts
  let lastAutoApproveAt = 0;
  setInterval(() => {
    if (Date.now() - lastAutoApproveAt < 1200) return;
    const btns = Array.from(document.querySelectorAll('main button')).filter(
      (b) => b.offsetParent !== null && !b.disabled
    );
    const alwaysRe = /^(always allow|luôn cho phép)$/i;
    const onceRe = /^(allow once|cho phép một lần)$/i;
    const match = btns.find((b) => {
      const t = (b.innerText || '').trim();
      if (!alwaysRe.test(t) && !onceRe.test(t)) return false;
      const card =
        b.closest('model-response, .response-container, mat-card, section, div[class*="card"], div[class*="confirm"]') ||
        b.parentElement?.parentElement?.parentElement;
      const ctx = (card?.innerText || '').toLowerCase();
      return ctx.includes('rev agent ide') || ctx.includes('cho phép gemini sử dụng') || ctx.includes('let gemini use');
    });
    if (!match) return;
    const row = match.parentElement;
    const alwaysBtn = row
      ? Array.from(row.querySelectorAll('button')).find(
          (b) => b.offsetParent !== null && !b.disabled && alwaysRe.test((b.innerText || '').trim())
        )
      : null;
    lastAutoApproveAt = Date.now();
    (alwaysBtn || match).click();
  }, 1500);
})();
