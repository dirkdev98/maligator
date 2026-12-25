const assert = require('node:assert/strict');
const minimist = require('minimist');

function catalogCommand(args) {
  const unknown = [];
  const parsed = minimist(args, {
    alias: { q: 'quiet', s: 'shop', l: 'limit' },
    string: ['shop', 'tag', '_'],
    boolean: ['quiet', 'color'],
    default: { shop: 'central', color: true, limit: 20 },
    '--': true,
    unknown(argument) {
      if (!argument.startsWith('-')) return true;
      unknown.push(argument);
      return false;
    },
  });
  if (unknown.length) throw new Error('unknown option ' + unknown[0]);
  const [command, ...products] = parsed._;
  if (command !== 'list' && command !== 'check') throw new Error('expected list or check');
  if (!Number.isInteger(parsed.limit) || parsed.limit < 1) throw new Error('limit must be positive');
  return { command, products, shop: parsed.shop, limit: parsed.limit, quiet: parsed.quiet,
    color: parsed.color, tags: [parsed.tag ?? []].flat(), verbatim: parsed['--'] };
}

const listed = catalogCommand(['list', '001', '-q', '-s', 'north', '--no-color', '-l', '3',
  '--tag', 'seasonal', '--tag', 'chilled', '--', '--literal', 'keep spaces']);
assert.deepEqual(listed, { command: 'list', products: ['001'], shop: 'north',
  limit: 3, quiet: true, color: false, tags: ['seasonal', 'chilled'],
  verbatim: ['--literal', 'keep spaces'] });
console.log('command:', listed.command);
console.log('product reference: leading zeroes preserved');
console.log('shop:', listed.shop);
console.log('maximum products:', listed.limit);
console.log('quiet:', listed.quiet);
console.log('color:', listed.color);
console.log('tags:', listed.tags.join(', '));
console.log('literal arguments:', listed.verbatim.join(' '));

const checked = catalogCommand(['check', '027']);
assert.deepEqual(checked, { command: 'check', products: ['027'], shop: 'central', limit: 20,
  quiet: false, color: true, tags: [], verbatim: [] });
console.log('default shop:', checked.shop);
console.log('default maximum:', checked.limit);
assert.throws(() => catalogCommand(['list', '--bogus']), /unknown option --bogus/);
console.log('unknown flag: rejected');
assert.throws(() => catalogCommand(['list', '--limit=-1']), /limit must be positive/);
console.log('negative limit: rejected');
