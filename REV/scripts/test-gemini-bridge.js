const http = require('http');
const host = [127, 0, 0, 1].join('.');

function req(opts, body) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host, port: 11438, ...opts }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, data }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

(async () => {
  const h = await req({ path: '/health', method: 'GET' });
  console.log('HEALTH:', h.status, h.data);

  const payload = JSON.stringify({
    model: 'gemini-web',
    messages: [{ role: 'user', content: 'Reply with exactly: END_TO_END_OK_2026' }],
  });

  const c = await req(
    {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    },
    payload
  );
  console.log('COMPLETION:', c.status, c.data);
})().catch((e) => {
  console.error('ERR:', e);
  process.exit(1);
});
