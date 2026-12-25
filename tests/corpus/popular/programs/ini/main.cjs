const assert = require('node:assert/strict');
const { parse, stringify } = require('ini');

const base = parse(`
; catalog defaults
active=true
[service]
host=localhost
workers=3
[service.headers]
language=en
labels[]=walks
labels[]=outdoors
`);

function configure(overrideText) {
  const local = parse(overrideText);
  const service = { ...base.service, ...local.service };
  const workers = Number(service.workers);
  if (!Number.isInteger(workers) || workers < 1 || workers > 16) {
    throw new RangeError('workers must be an integer from 1 to 16');
  }
  return { active: base.active, service };
}

const config = configure('[service]\nhost=staging.example\nworkers=5');
const written = stringify(config, { whitespace: true, sort: true });
const reopened = parse(written);
assert.equal(base.active, true);
assert.equal(base.service.host, 'localhost');
assert.equal(reopened.service.host, 'staging.example');
assert.equal(reopened.service.workers, '5');
assert.equal(reopened.service.headers.language, 'en');
assert.deepEqual(reopened.service.headers.labels, ['walks', 'outdoors']);
assert.match(written, /\[service\.headers\]/);
console.log('catalog enabled:', base.active);
console.log('default host:', base.service.host);
console.log('configured host:', reopened.service.host);
console.log('configured workers:', Number(reopened.service.workers));
console.log('header language:', reopened.service.headers.language);
console.log('header labels:', reopened.service.headers.labels.join(', '));
console.log('nested section: serialized');

const literal = parse('location="north;trail#3"\n').location;
assert.equal(literal, 'north;trail#3');
console.log('quoted punctuation:', literal);
assert.throws(() => configure('[service]\nworkers=zero'), /workers must be an integer/);
console.log('invalid worker limit: rejected');
assert.equal(base.service.workers, '3');
console.log('default workers after rejection:', base.service.workers);
