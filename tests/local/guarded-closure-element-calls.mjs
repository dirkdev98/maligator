// Closures pushed into an array and called back out of it in a loop that also writes
// their captured bindings. Any element can be replaced: the same template from another
// activation, a bound wrapper, another function, a getter or a non-callable value.
function makeReaders(tag) {
	let captured = 0;
	let steps = [1, 2];
	const readers = [];
	for (var i = 0; i < 3; i++) readers.push(() => captured + i);
	function visit(index) {
		let total = 0;
		for (let j = 0; j < steps.length; j++) {
			captured = j + steps[j];
			total += readers[index]();
		}
		return total;
	}
	return {
		readers,
		visit,
		current: () => `${tag} captured=${captured}`,
		steps(next) {
			steps = next;
		},
	};
}

function attempt(state, index) {
	try {
		return state.visit(index);
	} catch (error) {
		return error instanceof RangeError ? `${error.name}(${error.message})` : error.name;
	}
}

const a = makeReaders("a");
const b = makeReaders("b");
let last;
for (let round = 0; round < 2000; round++) last = a.visit(0) + a.visit(2);
console.log("warm", last, a.current());

a.steps([0, 1]);
for (let round = 0; round < 200; round++) last = a.visit(0) + a.visit(2);
console.log("steps", last, a.current());

a.steps(["x", 1]);
console.log("string step", a.visit(1), a.current());
a.steps([1.5, 2 ** 31]);
console.log("double steps", a.visit(1), a.current());
a.steps([1, 2]);

const own = a.readers[0];
a.readers[0] = b.readers[0];
console.log("other activation", a.visit(0), a.current(), b.current());
a.readers[0] = own;
for (let round = 0; round < 200; round++) last = a.visit(0);
console.log("restored", last, a.current());

a.readers[1] = own.bind(null);
console.log("bound", a.visit(1), a.current());

a.readers[1] = () => 100;
console.log("other function", a.visit(1), a.current());

let reads = 0;
Object.defineProperty(a.readers, 1, {
	get() {
		reads++;
		return reads % 2 === 0 ? own : () => a.current();
	},
	configurable: true,
});
console.log("getter", a.visit(1), reads, a.current());
delete a.readers[1];

a.readers[1] = () => {
	throw new RangeError("reader");
};
console.log("throws", attempt(a, 1), a.current());

a.readers[1] = 7;
console.log("non-callable", attempt(a, 1), a.current());

a.steps([]);
console.log("empty", a.visit(0), a.current());
