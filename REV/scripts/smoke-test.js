const { spawn } = require('child_process');

const proc = spawn(process.execPath, ['src/mcp-server.js'], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buf = '';
const responses = new Map();

proc.stdout.on('data', (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id && responses.has(msg.id)) {
        responses.get(msg.id)(msg);
        responses.delete(msg.id);
      }
    } catch {
      // ignore
    }
  }
});

proc.stderr.on('data', (d) => process.stderr.write(d));

let nextId = 1;
function send(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timeout: ${method}`)), 25000);
    responses.set(id, (msg) => {
      clearTimeout(t);
      resolve(msg);
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

(async () => {
  await send('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'e2e', version: '1.0' },
  });

  const nav = await send('tools/call', {
    name: 'browser_navigate',
    arguments: { url: 'https://example.com' },
  });
  console.log('NAVIGATE:', nav.result.content[0].text);

  const evalRes = await send('tools/call', {
    name: 'browser_evaluate',
    arguments: {
      expression:
        'return { title: document.title, ua: navigator.userAgent, h1: document.querySelector("h1")?.textContent };',
    },
  });
  console.log('EVALUATE:', evalRes.result.content[0].text);

  const shot = await send('tools/call', {
    name: 'browser_screenshot',
    arguments: { format: 'png' },
  });
  console.log('SCREENSHOT OK, mimeType:', shot.result.content[0].mimeType, 'base64 len:', shot.result.content[0].data?.length);

  proc.kill();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  proc.kill();
  process.exit(1);
});
