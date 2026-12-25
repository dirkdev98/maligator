const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const serveStatic = require('serve-static');

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'public-catalog-'));
  let server;
  try {
    await writeFile(join(root, 'index.html'), '<h1>Trail catalog</h1>');
    await writeFile(join(root, 'trails.txt'), 'ridge\ncreek\n');
    await writeFile(join(root, '.draft'), 'unpublished');
    const assets = serveStatic(root, { dotfiles: 'ignore', maxAge: '1h' });
    server = createServer((req, res) => assets(req, res, (error) => {
      res.statusCode = error?.statusCode ?? 404;
      res.end('asset unavailable');
    })).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;

    const home = await fetch(base);
    const html = await home.text();
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /^text\/html/);
    assert.equal(html, '<h1>Trail catalog</h1>');
    assert.equal(home.headers.get('cache-control'), 'public, max-age=3600');
    console.log('directory index:', home.status);
    console.log('index HTML:', html);
    console.log('asset caching: public');

    const range = await fetch(base + '/trails.txt', { headers: { range: 'bytes=0-4' } });
    const first = await range.text();
    assert.equal(range.status, 206);
    assert.equal(first, 'ridge');
    assert.equal(range.headers.get('content-range'), 'bytes 0-4/12');
    console.log('partial response:', range.status);
    console.log('partial range:', range.headers.get('content-range'));
    console.log('partial body:', first);

    const head = await fetch(base + '/trails.txt', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '12');
    assert.equal(await head.text(), '');
    console.log('HEAD length:', head.headers.get('content-length'));
    console.log('HEAD body: empty');

    for (const file of ['.draft', 'missing.txt']) {
      const unavailable = await fetch(base + '/' + file);
      assert.equal(unavailable.status, 404);
      assert.equal(await unavailable.text(), 'asset unavailable');
      console.log(file === '.draft' ? 'private asset:' : 'missing asset:', unavailable.status);
    }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await rm(root, { force: true, recursive: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
