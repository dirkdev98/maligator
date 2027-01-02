// Makes many arrays at one place, which learns from the first ones how long they get. Every line
// must match Node. The variable names what the place makes for a count of the memory it takes.

function collect(count) {
	const found = [];
	for (let at = 0; at < count; at++) found.push({ at });
	return found;
}
/** The same with numbers, which take no memory of their own. */
function count(length) {
	const found = [];
	for (let at = 0; at < length; at++) found.push(at);
	return found;
}
const ten = count(10);
/** A stack that loses its last elements in a copy and grows to its old length again. */
function dropAndGrow() {
	const shorter = ten.slice(0, -3);
	while (shorter.length < ten.length) shorter.push(0);
	return shorter;
}
const scenarios = {
	"with ten elements": () => count(10),
	"that lose their end in a copy and grow again": dropAndGrow,
	"that are whole copies": () => ten.slice(),
	"with ten elements at once": (at) => [at, at, at, at, at, at, at, at, at, at],
	"with two elements": () => count(2),
	"with two elements after a dozen of fourteen": (at) => count(at < 12 ? 14 : 2),
};
const scenario = process.env.ARRAYS;
if (scenario !== undefined) {
	const kept = Array.from({ length: 20_000 }, (_, at) => scenarios[scenario](at));
	console.log(kept.length);
} else {
	const numbers = (length) => {
		const made = [];
		for (let at = 0; at < length; at++) made.push(at * 1.5);
		return made;
	};
	const withoutEnd = (length) => numbers(length + 2).slice(0, -2);
	const list = (array) => JSON.stringify(array) + array.length;
	const changes = {
		"grows past its room": (array) => {
			for (let at = 0; at < 40; at++) array.push(at);
			return array;
		},
		"loses elements at both ends": (array) => {
			array.shift();
			array.pop();
			array.unshift("first", "second");
			return array;
		},
		"is emptied and filled again": (array) => {
			array.length = 0;
			for (let at = 0; at < 9; at++) array.push("again" + at);
			return array;
		},
		"gets a hole": (array) => {
			delete array[3];
			array[20] = "far";
			return [array, 3 in array, 12 in array];
		},
		"gets an index far away": (array) => {
			array[100_000] = 1;
			return [Object.keys(array).length, array.length, array[2], array[100_000]];
		},
		"is frozen": (array) => {
			Object.freeze(array);
			try {
				array.push(1);
			} catch (error) {
				return [error instanceof TypeError, array];
			}
			return array;
		},
		"gets a name": (array) => {
			array.name = "list";
			array.push("more");
			return [Object.keys(array), array.name, array];
		},
		"changes its order": (array) => array.reverse().sort((a, b) => (a < b ? 1 : -1)),
		"loses a part": (array) => [
			array.splice(2, 3, "x"),
			array.slice(1, 9),
			array.concat([1]),
		],
	};
	for (const [name, change] of Object.entries(changes))
		for (const length of [0, 4, 5, 9, 14, 15, 16, 17, 33]) {
			// The place has learned by now, whatever it made for the line before.
			for (let at = 0; at < 30; at++) numbers(9);
			console.log(
				name,
				length,
				list(change(numbers(length))),
				list(change(withoutEnd(length))),
			);
		}
	const kept = [];
	for (let at = 0; at < 3000; at++) {
		const found = collect(at % 20);
		if (at % 10 === 0) kept.push(found);
	}
	// Old arrays that get young elements.
	for (const [at, found] of kept.entries())
		for (let more = 0; more < at % 12; more++) found.push({ at });
	for (let at = 0; at < 3000; at++) collect(at % 20);
	console.log(kept.map((found) => found.map((entry) => entry.at).join()).join(";"));
	// Each of these calls is in progress while the others make theirs.
	const nested = (depth) => {
		const path = [];
		for (let at = 0; at < depth; at++) path.push(at, ...nested(depth - 1).slice(0, 1));
		return path;
	};
	console.log(list(nested(6)));
}
