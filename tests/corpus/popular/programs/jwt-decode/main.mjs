import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { InvalidTokenError, jwtDecode } from 'jwt-decode';

function sampleToken(header, claims) {
  const parts = [header, claims].map((value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url'));
  const signature = createHmac('sha256', 'fictional sample token key')
    .update(parts.join('.')).digest('base64url');
  return [...parts, signature].join('.');
}

const issuer = 'https://accounts.example';
const header = { typ: 'JWT', alg: 'HS256' };
const claims = { iss: issuer, aud: ['library', 'catalog'], locale: 'nl',
  name: 'Noor van Dijk', scope: 'catalog:view account:view' };
const token = sampleToken(header, claims);

function preview(encoded) {
  const metadata = jwtDecode(encoded, { header: true });
  const payload = jwtDecode(encoded);
  return {
    type: metadata.typ,
    algorithm: metadata.alg,
    banner: payload.iss === issuer ? payload.name : 'External account',
    audience: payload.aud.join(', '),
    language: payload.locale,
    permissions: payload.scope.split(' ').map((scope) => scope.split(':')[0]).join(', '),
  };
}

const first = preview(token);
assert.deepEqual(first, {
  type: 'JWT', algorithm: 'HS256', banner: 'Noor van Dijk',
  audience: 'library, catalog', language: 'nl', permissions: 'catalog, account',
});
console.log('preview trust: unverified');
for (const [field, value] of Object.entries(first)) console.log(field + ':', value);

const external = preview(sampleToken(header, { ...claims, iss: 'https://visitor.example' }));
assert.equal(external.banner, 'External account');
console.log('visitor banner:', external.banner);

assert.throws(() => preview('single-segment'), InvalidTokenError);
console.log('malformed token: rejected');
const [encodedHeader, , signature] = token.split('.');
assert.throws(() => preview(encodedHeader + '.eA.' + signature), InvalidTokenError);
console.log('non-JSON claims: rejected');
