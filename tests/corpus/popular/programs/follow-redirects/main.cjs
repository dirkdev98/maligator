const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { http } = require('follow-redirects');

function send(base, route, data, maxRedirects = 5) {
  const hops = [];
  return new Promise((resolve, reject) => {
    const req = http.request(base + route, {
      method: data ? 'POST' : 'GET',
      maxRedirects,
      beforeRedirect(options, response) {
        hops.push(response.statusCode + ' ' + options.method + ' ' + options.path);
      },
    }, (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, body, hops }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function main() {
  const server = createServer(async (req, res) => {
    const redirect = { '/old': [301, '/latest'], '/latest': [302, '/catalog'],
      '/upload': [307, '/save'], '/create': [303, '/receipt'], '/loop': [302, '/loop'] };
    if (Object.hasOwn(redirect, req.url)) {
      const [status, location] = redirect[req.url];
      res.writeHead(status, { location }).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end(req.method + ' ' + req.url + ' ' + (body || '(empty)'));
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    for (const [route, data, body, hops] of [
      ['/old', undefined, 'GET /catalog (empty)', ['301 GET /latest', '302 GET /catalog']],
      ['/upload', 'fieldnote', 'POST /save fieldnote', ['307 POST /save']],
      ['/create', 'fieldnote', 'GET /receipt (empty)', ['303 GET /receipt']],
    ]) {
      const result = await send(base, route, data);
      assert.deepEqual(result, { status: 200, body, hops });
      for (const hop of result.hops) console.log('redirect status and method:', hop.split(' ').slice(0, 2).join(' '));
      console.log('destination status:', result.status);
      console.log('destination payload:', data && body.startsWith('POST') ? 'fieldnote' : '(empty)');
    }
    await assert.rejects(send(base, '/loop', undefined, 2), { code: 'ERR_FR_TOO_MANY_REDIRECTS' });
    console.log('redirect loop: rejected at hop limit');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
