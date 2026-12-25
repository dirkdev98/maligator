const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const webpack = require('webpack');

function build(config) {
  return new Promise((resolve, reject) => {
    webpack(config, (error, stats) => {
      if (error) reject(error);
      else resolve(stats);
    });
  });
}

async function main() {
  const workspace = await mkdtemp(join(tmpdir(), 'catalog-bundle-'));
  try {
    await writeFile(join(workspace, 'price.cjs'),
      'exports.total = (price, units) => price * units;\n');
    await writeFile(join(workspace, 'catalog.json'),
      JSON.stringify({ product: 'map', cents: 850 }));
    await writeFile(join(workspace, 'catalog.cjs'), [
      "const { total } = require('@price');",
      "const item = require('./catalog.json');",
      'module.exports = (units) => ({ product: item.product, cents: total(item.cents, units) });',
    ].join('\n'));

    const config = {
      context: workspace,
      mode: 'development',
      target: 'node',
      devtool: 'source-map',
      cache: false,
      optimization: { emitOnErrors: false },
      entry: './catalog.cjs',
      resolve: { alias: { '@price': join(workspace, 'price.cjs') } },
      output: { path: join(workspace, 'dist'), filename: 'catalog.cjs',
        library: { type: 'commonjs2' } },
    };
    const stats = await build(config);
    assert.equal(stats.hasErrors(), false);
    assert.equal(stats.hasWarnings(), false);
    const report = stats.toJson({ all: false, assets: true, modules: true });
    assert.ok(report.assets.some(({ name }) => name === 'catalog.cjs'));
    assert.ok(report.modules.some(({ name }) => name === './catalog.json'));
    console.log('catalog bundle: built');
    console.log('build warnings: none');
    console.log('main asset: emitted');

    const bundle = join(config.output.path, 'catalog.cjs');
    const map = JSON.parse(await readFile(bundle + '.map', 'utf8'));
    for (const source of ['catalog.cjs', 'price.cjs']) {
      assert.ok(map.sources.some((name) => name.endsWith('/' + source)));
    }
    console.log('source map: entry mapped');
    console.log('catalog JSON: bundled');
    console.log('source map: alias target mapped');

    const products = require(bundle);
    assert.deepEqual(products(2), { product: 'map', cents: 1700 });
    console.log('bundled product:', products(2).product);
    console.log('two products in cents:', products(2).cents);

    const previousBundle = await readFile(bundle);
    const failure = await build({ ...config, entry: './missing.cjs' });
    assert.equal(failure.hasErrors(), true);
    assert.match(failure.toJson({ all: false, errors: true }).errors[0].message, /Can't resolve/);
    console.log('missing entry: compilation error');
    assert.deepEqual(await readFile(bundle), previousBundle);
    console.log('previous bundle: preserved');
  } finally {
    await rm(workspace, { force: true, recursive: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
