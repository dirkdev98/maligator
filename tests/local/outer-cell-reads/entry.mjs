// Closures that read outer cells only their owners assign, next to owners and call
// paths that can change such a cell while a closure runs.
import { aliasedReads, scale, step } from "./steps.cjs";

const results = [];
const record = (label, value) => results.push(`${label}=${value}`);

function scenario(label, depth) {
	let steps = [1, 2];
	function makeReaders() {
		let captured = 0;
		const readers = [];
		for (var i = 0; i < 3; i++) readers.push(() => captured + i);
		function visit(index) {
			let total = 0;
			for (let j = 0; j < steps.length; j++) {
				captured = j + steps[j];
				total += readers[index]();
				// Another activation assigns its own cell, never this one.
				if (depth > 0 && j === 0) total += scenario(`${label}.inner`, depth - 1);
			}
			return total;
		}
		return {
			visit,
			current() {
				return captured;
			},
		};
	}
	const state = makeReaders();
	let sum = 0;
	for (let round = 0; round < 3; round++) sum += state.visit(0) + state.visit(2);
	if (depth > 0) record(`${label}.before`, `${sum}:${state.current()}`);
	steps = [0, 1, 5];
	sum = state.visit(1);
	if (depth > 0) record(`${label}.after`, `${sum}:${state.current()}`);
	return sum;
}
scenario("outer", 1);

// A generator owner resumes between its closure's reads and assigns the cell.
function* counter() {
	let cell = 1;
	const peekCell = (resume) => {
		const before = cell;
		resume();
		return `${before},${cell}`;
	};
	yield peekCell;
	cell = 2;
	yield 0;
}
const generator = counter();
const peek = generator.next().value;
record(
	"generator",
	peek(() => generator.next()),
);

// A read before the owner initializes the cell throws on each use.
function early() {
	const readEarly = () => {
		try {
			return cell + cell;
		} catch (error) {
			return error.name;
		}
	};
	const first = readEarly();
	let cell = 3;
	return `${first},${readEarly()}`;
}
record("early", early());

// A sloppy owner's arguments object writes its parameter cell.
record("aliased", aliasedReads(5));

// Methods of the literal a factory returns, before and after one is replaced.
function makeCounter() {
	let count = 0;
	return {
		bump(by) {
			count += by;
			return count;
		},
		get() {
			return count;
		},
	};
}
const tally = makeCounter();
let bumped = 0;
for (let k = 0; k < 4; k++) bumped += tally.bump(k);
tally.bump = (by) => -by;
for (let k = 0; k < 2; k++) bumped += tally.bump(k);
record("factory", `${bumped}:${tally.get()}`);

// Named imports of CommonJS exports, one of them reassigned before export.
let imported = 0;
for (let k = 0; k < 5; k++) imported += step(k) + scale(k);
record("imported", imported);

console.log(results.join("\n"));
