const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer, get } = require('node:http');
const { brotliDecompressSync, gunzipSync } = require('node:zlib');
const compression = require('compression');

const catalog = 'ridge,creek,grove\n'.repeat(120);
const compress = compression({ threshold: 256 });

function read(base, route, encoding) {
  return new Promise((resolve, reject) => {
    get(base + route, { headers: { 'accept-encoding': encoding } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ headers: res.headers, bytes: Buffer.concat(chunks) }));
      res.on('error', reject);
    }).on('error', reject);
  });
}

async function main() {
  const server = createServer((req, res) => compress(req, res, () => {
    res.setHeader('content-type', 'text/plain');
    if (req.url === '/raw') res.setHeader('cache-control', 'no-transform');
    const text = req.url === '/health' ? 'ready' : catalog;
    res.setHeader('content-length', Buffer.byteLength(text));
    res.end(text);
  })).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    for (const [encoding, decompress] of [['gzip', gunzipSync], ['br', brotliDecompressSync]]) {
      const result = await read(base, '/catalog', encoding);
      assert.equal(result.headers['content-encoding'], encoding);
      assert.match(result.headers.vary, /Accept-Encoding/i);
      assert.ok(result.bytes.length < Buffer.byteLength(catalog));
      assert.equal(decompress(result.bytes).toString(), catalog);
      console.log('negotiated:', result.headers['content-encoding']);
      console.log('vary:', result.headers.vary);
      console.log('catalog round-trip:', encoding);
    }
    for (const [route, encoding, expected, reason] of [
      ['/raw', 'gzip', catalog, 'no-transform'],
      ['/health', 'gzip', 'ready', 'below threshold'],
      ['/catalog', 'x-unknown', catalog, 'unsupported encoding'],
    ]) {
      const result = await read(base, route, encoding);
      assert.equal(result.headers['content-encoding'], undefined);
      assert.equal(result.bytes.toString(), expected);
      console.log('identity response:', reason);
      console.log('identity payload:', expected === catalog ? 'catalog' : expected);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
