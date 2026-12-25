import assert from 'node:assert/strict';
import { format, parse } from 'content-type';

function routeUpload(header) {
  const { type, parameters } = parse(header);
  if (type === 'text/csv') {
    const charset = parameters.charset?.toLowerCase() ?? 'utf-8';
    if (charset !== 'utf-8') throw new RangeError('CSV requires UTF-8');
    return { parser: 'spreadsheet', type, parameters: { charset } };
  }
  if (type === 'multipart/form-data') {
    if (!parameters.boundary) throw new RangeError('upload boundary required');
    return { parser: 'form', type, parameters: { boundary: parameters.boundary } };
  }
  throw new RangeError('upload media type unsupported');
}

for (const [header, expectedRoute, expectedHeader] of [
  ['TEXT/CSV; Charset="UTF-8"', 'spreadsheet', 'text/csv; charset=utf-8'],
  ['text/csv', 'spreadsheet', 'text/csv; charset=utf-8'],
  ['multipart/form-data; boundary="field notes"', 'form',
    'multipart/form-data; boundary="field notes"'],
]) {
  const result = routeUpload(header);
  assert.equal(result.parser, expectedRoute);
  assert.equal(format(result), expectedHeader);
  const canonical = routeUpload(format(result));
  assert.deepEqual(canonical, result);
  console.log('parser:', result.parser);
  console.log('canonical header:', format(result));
  console.log('canonical routing: stable');
}

assert.throws(() => routeUpload('text/csv; charset=latin1'), /CSV requires UTF-8/);
console.log('unsupported CSV character set: rejected');
assert.throws(() => routeUpload('multipart/form-data'), /upload boundary required/);
console.log('multipart upload without boundary: rejected');
assert.throws(
  () => format({ type: 'text csv' }),
  { name: 'TypeError', message: /Invalid type/ },
);
console.log('invalid media type: refused by formatter');
