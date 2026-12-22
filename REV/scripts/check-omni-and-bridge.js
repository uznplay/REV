const http = require('http');

const BRIDGE_HOST = [127, 0, 0, 1].join('.');
const BRIDGE_PORT = 11438;
const OMNI_PORT = Number(process.env.OMNI_PORT || 20128);

function getJson(host, port, path, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host, port, path, timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Timeout GET http://${host}:${port}${path}`));
    });
    req.on('error', reject);
  });
}

(async () => {
  try {
    const h = await getJson(BRIDGE_HOST, BRIDGE_PORT, '/health', 3000);
    console.log('BRIDGE_HEALTH:', h.status, h.body);
  } catch (e) {
    console.log('BRIDGE_HEALTH_ERR:', e.message);
  }

  try {
    const m = await getJson(BRIDGE_HOST, OMNI_PORT, '/v1/models', 3000);
    console.log('OMNI_MODELS:', m.status, m.body.slice(0, 400));
  } catch (e) {
    console.log('OMNI_MODELS_ERR:', e.message);
  }
})();
