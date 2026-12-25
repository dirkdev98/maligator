import assert from 'node:assert/strict';
import Mustache from 'mustache';

const order = [
  'Order for {{customer}}',
  '{{#items}}{{> item}}{{/items}}',
  '{{^items}}No items selected\n{{/items}}',
  'Pickup at {{shop}}',
  'Instructions: {{{instructions}}}',
].join('\n');
const partials = { item: '{{quantity}} x {{label}} from {{shop}}\n' };
const view = {
  customer: 'Sam & Lee',
  shop: 'Ridge Market',
  instructions: '<em>Bring a bag</em>',
  items: [{ quantity: 2, label: 'Pears' }, { quantity: 1, label: 'Tea <mint>' }],
};

Mustache.parse(order);
console.log('receipt template: parsed');
const printed = Mustache.render(order, view, partials);
const lines = printed.split('\n').filter(Boolean);
assert.deepEqual(lines, [
  'Order for Sam &amp; Lee',
  '2 x Pears from Ridge Market',
  '1 x Tea &lt;mint&gt; from Ridge Market',
  'Pickup at Ridge Market',
  'Instructions: <em>Bring a bag</em>',
]);
for (const line of lines) console.log(line);

const empty = Mustache.render(order, { ...view, items: [] }, partials);
assert.match(empty, /No items selected/);
assert.doesNotMatch(empty, /Pears/);
console.log('empty receipt: shows empty section');
console.log('partial values: inherit shop name');

const badge = Mustache.render('[[shop]] / {{shop}}', view, {}, { tags: ['[[', ']]'] });
assert.equal(badge, 'Ridge Market / {{shop}}');
console.log('custom delimiters:', badge);

assert.throws(() => Mustache.parse('{{#items}}{{name}}'), /unclosed section/i);
console.log('unclosed receipt section: rejected');
