import assert from 'node:assert/strict';
import { request } from 'node:http';
import nock from 'nock';

const origin = 'http://inventory.example';
function inventory(method, path, input) {
  return new Promise((resolve, reject) => {
    const req = request(origin + path, { method, headers: {
      authorization: 'Bearer fixture-access', 'content-type': 'application/json',
    } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, revision: res.headers['x-revision'],
            body: JSON.parse(Buffer.concat(chunks).toString()) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.end(input && JSON.stringify(input));
  });
}

async function main() {
  nock.disableNetConnect();
  try {
    const mock = nock(origin, { reqheaders: { authorization: 'Bearer fixture-access' } })
      .get('/catalog').query({ section: 'trails' })
      .reply(200, { products: ['map', 'guide'] }, { 'x-revision': 'draft' })
      .post('/reservations', { product: 'map', count: 2 })
      .reply(201, { confirmation: 'accepted', count: 2 })
      .get('/health').reply(503, { reason: 'maintenance' });
    assert.equal(mock.isDone(), false);
    assert.equal(mock.pendingMocks().length, 3);
    console.log('inventory expectations:', mock.pendingMocks().length);

    const catalog = await inventory('GET', '/catalog?section=trails');
    assert.deepEqual(catalog, { status: 200, revision: 'draft', body: { products: ['map', 'guide'] } });
    console.log('catalog status:', catalog.status);
    console.log('catalog items:', catalog.body.products.join(', '));
    console.log('catalog revision:', catalog.revision);

    const reserve = await inventory('POST', '/reservations', { product: 'map', count: 2 });
    assert.deepEqual(reserve.body, { confirmation: 'accepted', count: 2 });
    assert.equal(reserve.status, 201);
    console.log('reservation status:', reserve.status);
    console.log('reserved copies:', reserve.body.count);

    const health = await inventory('GET', '/health');
    assert.equal(health.status, 503);
    assert.equal(health.body.reason, 'maintenance');
    console.log('inventory unavailable:', health.status);
    console.log('failure reason:', health.body.reason);
    mock.done();
    console.log('required requests: matched');

    const unmatched = await inventory('GET', '/unregistered');
    assert.equal(unmatched.status, 501);
    assert.equal(unmatched.body.code, 'ERR_NOCK_NO_MATCH');
    console.log('unexpected request: refused');
  } finally {
    nock.cleanAll();
    nock.enableNetConnect();
    nock.restore();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
