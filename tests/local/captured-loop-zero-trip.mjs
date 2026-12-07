// A promoted captured loop called with an empty array returns its entry value, and the
// same call site still runs and publishes the loop once the array has elements again.
function makeReaders() {
	let captured = 0;
	const readers = [];
	for (var i = 0; i < 3; i++) readers.push(() => captured + i);
	function visit(steps, index) {
		let total = 0;
		for (let j = 0; j < steps.length; j++) {
			captured = j + steps[j];
			total += readers[index]();
		}
		return total;
	}
	return { visit, current: () => captured };
}

const state = makeReaders();
const empty = [];
const filled = [1, 2];
const zeroTripCalls = Number(process.argv[2] ?? 20000);
let sum = 0;
for (let round = 0; round < zeroTripCalls; round++) sum += state.visit(empty, round % 3);
console.log("zero trips", zeroTripCalls, "sum", sum, "captured", state.current());
console.log(
	"filled",
	state.visit(filled, 0),
	state.visit(filled, 2),
	"captured",
	state.current(),
);
console.log("empty again", state.visit(empty, 1), "captured", state.current());
console.log("holey", state.visit([, 4], 0), "captured", state.current());
console.log("strings", state.visit(["a", "b"], 1), "captured", state.current());
