const assert = require('node:assert/strict');
const { once } = require('node:events');
const connect = require('connect');

const app = connect();
const visits = [];
app.use((req, res, next) => {
  visits.push(req.method + ' ' + req.url);
  res.setHeader('x-catalog', 'open');
  next();
});
app.use('/library', (req, res, next) => {
  if (req.url === '/books') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(['atlas', 'almanac']));
    return;
  }
  if (req.url === '/closed') {
    const error = new Error('library closed');
    error.status = 503;
    next(error);
    return;
  }
  next();
});
app.use((err, req, res, next) => {
  res.statusCode = err.status ?? 500;
  res.end(err.message);
});

async function main() {
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const listed = await fetch(base + '/library/books');
    const books = await listed.json();
    assert.equal(listed.status, 200);
    assert.deepEqual(books, ['atlas', 'almanac']);
    assert.equal(listed.headers.get('x-catalog'), 'open');
    console.log('catalog response:', listed.status);
    console.log('catalog media:', listed.headers.get('content-type'));
    console.log('catalog books:', books.join(', '));
    console.log('shared header:', listed.headers.get('x-catalog'));

    const closed = await fetch(base + '/library/closed');
    const errorBody = await closed.text();
    assert.equal(closed.status, 503);
    assert.equal(errorBody, 'library closed');
    console.log('error middleware status:', closed.status);
    console.log('error middleware message:', errorBody);

    const missing = await fetch(base + '/library/missing');
    await missing.text();
    assert.equal(missing.status, 404);
    console.log('unhandled route:', missing.status);
    assert.deepEqual(visits, ['GET /library/books', 'GET /library/closed', 'GET /library/missing']);
    for (const route of ['book list', 'closed library', 'missing resource']) {
      console.log('shared middleware visited:', route);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
