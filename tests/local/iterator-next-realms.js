const foreign = $262.createRealm().global;
const collectGarbage =
	globalThis.__mal_collect_garbage ?? globalThis.gc ?? globalThis.$262?.gc ?? (() => {});
const events = [];
const { Array: CallerArray, Error: CallerError, TypeError: CallerTypeError } = globalThis;

function iterate(next, limit) {
	const iterator = { index: 0, limit, next };
	const iterable = {
		[Symbol.iterator]() {
			return iterator;
		},
	};
	for (const value of iterable) {
		collectGarbage();
		events.push(
			value[0] === iterator,
			value[1],
			value instanceof foreign.Array,
			[] instanceof CallerArray,
		);
	}
	events.push(new Error("after the loop") instanceof CallerError);
}

const sloppy = foreign.Function(
	"return this.index < this.limit ? { value: [this, this.index++], done: false } : { done: true };",
);
const strict = foreign.Function(
	"'use strict'; return this.index < this.limit ? { value: [this, this.index++], done: false } : { done: true };",
);
for (let round = 0; round < 3; round++) {
	iterate(sloppy, 2);
	iterate(strict, 1);
}

try {
	iterate(foreign.Function("return 1;"), 1);
} catch (error) {
	events.push(error instanceof CallerTypeError, error instanceof foreign.TypeError);
}
try {
	iterate(foreign.Function("throw new RangeError('fictional foreign failure');"), 1);
} catch (error) {
	events.push(error instanceof foreign.RangeError, error.message);
}
events.push(new Error("after the throws") instanceof CallerError);
console.log(JSON.stringify(events));
