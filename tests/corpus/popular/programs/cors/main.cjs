const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const cors = require('cors');

const dashboard = 'https://dashboard.example';
const allow = cors({
  credentials: true,
  methods: ['GET', 'PATCH'],
  allowedHeaders: ['content-type', 'x-csrf'],
  exposedHeaders: ['x-quota'],
  maxAge: 600,
  origin(origin, done) {
    if (!origin || origin === dashboard) done(null, origin ?? false);
    else done(new Error('origin rejected'));
  },
});

async function main() {
  let served = 0;
  const server = createServer((req, res) => allow(req, res, (error) => {
    if (error) {
      res.statusCode = 403;
      res.end(error.message);
      return;
    }
    res.setHeader('x-quota', '8');
    served++;
    res.end('account summary');
  })).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const preflight = await fetch(base, {
      method: 'OPTIONS',
      headers: { origin: dashboard, 'access-control-request-method': 'PATCH',
        'access-control-request-headers': 'content-type,x-csrf' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(served, 0);
    console.log('preflight:', preflight.status);
    for (const [header, expected] of Object.entries({
      'access-control-allow-origin': dashboard,
      'access-control-allow-methods': 'GET,PATCH',
      'access-control-allow-headers': 'content-type,x-csrf',
      'access-control-allow-credentials': 'true',
      'access-control-max-age': '600',
    })) {
      assert.equal(preflight.headers.get(header), expected);
      console.log(header, header === 'access-control-max-age' ? 'advertised' : preflight.headers.get(header));
    }

    const read = await fetch(base, { headers: { origin: dashboard } });
    assert.equal(await read.text(), 'account summary');
    assert.equal(read.headers.get('access-control-expose-headers'), 'x-quota');
    assert.equal(read.headers.get('x-quota'), '8');
    console.log('exposed header:', read.headers.get('access-control-expose-headers'));
    console.log('quota:', read.headers.get('x-quota'));

    const rejected = await fetch(base, { headers: { origin: 'https://other.example' } });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers.get('access-control-allow-origin'), null);
    assert.equal(await rejected.text(), 'origin rejected');
    assert.equal(served, 1);
    console.log('unknown origin:', rejected.status);
    console.log('requests reaching account handler:', served);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
