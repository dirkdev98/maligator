import assert from 'node:assert/strict';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

const encoder = new TextEncoder();
const secret = encoder.encode('local test key for fictional inventory webhooks');

function sign(chunks: string[]) {
  const mac = hmac.create(sha256, secret);
  for (const chunk of chunks) mac.update(encoder.encode(chunk));
  return Buffer.from(mac.digest());
}

function agrees(body: string, header?: string) {
  if (!header || !/^sha256=[a-f0-9]{64}$/.test(header)) return false;
  const supplied = Buffer.from(header.slice('sha256='.length), 'hex');
  return timingSafeEqual(sign([body]), supplied);
}

const parts = ['{"kind":"stock",', '"shelf":"north","delta":3}'];
const body = parts.join('');
const signature = sign(parts);
const platform = createHmac('sha256', secret).update(body).digest();
assert.deepEqual(signature, platform);
assert.deepEqual(signature, sign([body]));
assert.equal(signature.byteLength, 32);
console.log('streamed webhook: matches one-shot signature');
console.log('platform HMAC: matches');
console.log('signature bytes:', signature.byteLength);

const header = 'sha256=' + signature.toString('hex');
for (const [label, payload, received, expected] of [
  ['inventory update', body, header, true],
  ['altered quantity', body.replace('3', '4'), header, false],
  ['reordered payload', '{"delta":3,"shelf":"north","kind":"stock"}', header, false],
  ['truncated signature', body, header.slice(0, -2), false],
  ['invalid signature encoding', body, 'sha256=' + 'zz'.repeat(32), false],
  ['missing signature', body, undefined, false],
  ['empty payload', '', header, false],
] as const) {
  const accepted = agrees(payload, received);
  assert.equal(accepted, expected);
  console.log(label + ':', accepted ? 'accepted' : 'rejected');
}
