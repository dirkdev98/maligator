// Stores in the bindings of a module, from its functions and across modules.
import { add, latest, total } from "./module-counters-other.mjs";

const lines = [];
const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return `${error.name}: ${error.message}`;
	}
};

const early = {
	store: attempt(() => store(1)),
	update: attempt(() => update()),
	caught: caughtStore(1),
	hoisted: attempt(() => bump()),
};
lines.push(JSON.stringify(early));

let count = 0;
let object = null;
let text = "";
var hoisted = 10;
const fixed = 1;

function store(value) {
	count = value;
	return count;
}
function update() {
	return count++;
}
function caughtStore(value) {
	try {
		count = value;
	} catch (error) {
		return error.name;
	}
	return "stored";
}
function bump() {
	hoisted = (hoisted ?? 0) + 1;
	return hoisted;
}
function keep(i) {
	object = { i, before: i % 5 ? object : null };
	text += i % 10;
}
const readOnly = () => {
	fixed = 2;
};

for (let i = 0; i < 1000; i++) {
	update();
	keep(i);
	add(i);
	if (i % 250 === 0) (globalThis.__mal_collect_garbage ?? globalThis.gc)();
}
// A branch that a call skips uses the bindings of the function's later code first.
let odd = 0;
let calls = 0;
function branches(value) {
	if (value & 1) {
		odd += value;
		calls++;
	}
	calls++;
	return calls + odd;
}
lines.push(String([branches(2), branches(3), branches(4), odd, calls]));
let depth = 0;
for (let at = object; at !== null; at = at.before) depth++;
lines.push(JSON.stringify([count, depth, object.i, text.length, total, latest.value]));
lines.push(JSON.stringify([store(5), update(), count, caughtStore(7), count, bump()]));
lines.push(String(attempt(readOnly)));
lines.push(
	// The right side runs before the store, and an exception there leaves the binding alone.
	String(
		attempt(() => {
			count = (() => {
				throw new RangeError("right side");
			})();
		}),
	),
	String(count),
);
console.log(lines.join("\n"));
