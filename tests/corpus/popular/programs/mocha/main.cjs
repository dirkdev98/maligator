const assert = require('node:assert/strict');
const Mocha = require('mocha');

const results = [];
class CheckoutReporter {
  constructor(runner) {
    runner.on('pass', (test) => results.push(['passed', test.title]));
    runner.on('pending', (test) => results.push(['pending', test.title]));
    runner.on('fail', (test, error) => results.push(['failed', test.title, error.message]));
  }
}

async function main() {
  const check = new Mocha({ reporter: CheckoutReporter });
  const checkout = Mocha.Suite.create(check.suite, 'catalog checkout');
  const lifecycle = [];
  let basket;
  checkout.beforeAll(() => lifecycle.push('read catalog'));
  checkout.beforeEach(() => {
    basket = [];
    lifecycle.push('open basket');
  });
  checkout.afterEach(() => {
    basket = undefined;
    lifecycle.push('close basket');
  });
  checkout.afterAll(() => lifecycle.push('close catalog'));

  checkout.addTest(new Mocha.Test('adds a product', () => {
    basket.push('map');
    assert.deepEqual(basket, ['map']);
  }));
  checkout.addTest(new Mocha.Test('starts each checkout empty', async () => {
    await Promise.resolve();
    assert.deepEqual(basket, []);
  }));
  checkout.addTest(new Mocha.Test('offers pickup'));
  checkout.addTest(new Mocha.Test('declines an empty invoice', () => {
    throw new Error('invoicing offline');
  }));

  const failures = await new Promise((resolve) => check.run(resolve));
  assert.equal(failures, 1);
  assert.deepEqual(results, [
    ['passed', 'adds a product'],
    ['passed', 'starts each checkout empty'],
    ['pending', 'offers pickup'],
    ['failed', 'declines an empty invoice', 'invoicing offline'],
  ]);
  assert.deepEqual(lifecycle, ['read catalog', 'open basket', 'close basket', 'open basket',
    'close basket', 'open basket', 'close basket', 'close catalog']);
  for (const result of results) console.log(result.join(' | '));
  for (const event of lifecycle) console.log('hook:', event);
  console.log('reported failures:', failures);
  check.dispose();
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
