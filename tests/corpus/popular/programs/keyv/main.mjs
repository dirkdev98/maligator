import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Keyv } from 'keyv';

const backing = new Map();
const catalog = new Keyv({ store: backing, namespace: 'catalog' });
const preview = new Keyv({ store: backing, namespace: 'preview' });
try {
  const book = { title: 'Ridge Walks', available: 2 };
  assert.equal(await catalog.set('featured', book), true);
  assert.equal(await preview.set('featured', { ...book, available: 0 }), true);
  const publicCopy = await catalog.get('featured');
  const draftCopy = await preview.get('featured');
  assert.deepEqual(publicCopy, book);
  assert.deepEqual(draftCopy, { ...book, available: 0 });
  console.log('catalog title:', publicCopy.title);
  console.log('catalog stock:', publicCopy.available);
  console.log('preview stock:', draftCopy.available);

  publicCopy.available = 99;
  assert.equal((await catalog.get('featured')).available, 2);
  console.log('read mutation: stored catalog remains intact');

  await catalog.set('hold', { copies: 1 }, 5);
  await delay(25);
  assert.equal(await catalog.get('hold'), undefined);
  assert.equal(await catalog.has('hold'), false);
  console.log('expired hold: unavailable');

  const publicKeys = [];
  for await (const [key] of catalog.iterator()) publicKeys.push(key);
  assert.deepEqual(publicKeys, ['featured']);
  console.log('visible public keys:', publicKeys.join(', '));

  assert.equal(await catalog.delete('unknown'), false);
  console.log('delete missing record: reported absent');
  assert.equal(await preview.delete('featured'), true);
  assert.equal(await preview.has('featured'), false);
  console.log('delete preview record: removed');
  assert.equal(await catalog.has('featured'), true);
  console.log('catalog after preview deletion: still present');

  await catalog.clear();
  assert.equal(await catalog.has('featured'), false);
  console.log('clear catalog: empty');
} finally {
  await Promise.all([catalog.disconnect(), preview.disconnect()]);
}
