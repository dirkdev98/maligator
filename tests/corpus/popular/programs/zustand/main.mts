import assert from 'node:assert/strict';
import { createStore } from 'zustand/vanilla';
import { subscribeWithSelector } from 'zustand/middleware';

type Basket = {
  quantities: Record<string, number>;
  note: string;
  add: (sku: string, units: number) => void;
  remove: (sku: string) => void;
  annotate: (note: string) => void;
};

const store = createStore<Basket>()(subscribeWithSelector((set) => ({
  quantities: {},
  note: '',
  add: (sku, units) => {
    if (!Number.isInteger(units) || units < 1) throw new RangeError('units must be positive');
    set(({ quantities }) => ({ quantities: { ...quantities, [sku]: (quantities[sku] ?? 0) + units } }));
  },
  remove: (sku) => set(({ quantities }) => {
    const next = { ...quantities };
    delete next[sku];
    return { quantities: next };
  }),
  annotate: (note) => set({ note }),
})));

const totals: Array<[number, number]> = [];
const unsubscribe = store.subscribe(
  (state) => Object.values(state.quantities).reduce((sum, units) => sum + units, 0),
  (next, previous) => totals.push([previous, next]),
  { fireImmediately: true },
);
const actions = store.getState();
actions.add('tea', 2);
actions.add('bread', 1);
actions.annotate('collect upstairs');
actions.add('tea', 1);
actions.remove('bread');
assert.deepEqual(store.getState().quantities, { tea: 3 });
assert.deepEqual(totals, [[0, 0], [0, 2], [2, 3], [3, 4], [4, 3]]);
for (const [before, after] of totals) console.log('basket total:', before, 'to', after);
assert.equal(store.getState().note, 'collect upstairs');
console.log('pickup note:', store.getState().note);

assert.throws(() => actions.add('tea', -2), /units must be positive/);
assert.equal(store.getState().quantities.tea, 3);
console.log('invalid quantity: rejected');
console.log('tea after rejection:', store.getState().quantities.tea);

unsubscribe();
actions.add('bread', 2);
assert.equal(totals.length, 5);
assert.deepEqual(store.getInitialState().quantities, {});
console.log('changes after unsubscribe: unobserved');
console.log('initial basket: empty');
