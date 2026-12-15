function countMatches(rows, values) {
	let count = 0;
	for (const [id, adjustment] of rows) {
		let key = id + adjustment;
		if (id < 0) key = adjustment;
		count += values.some((value) => value === id || value === key);
	}
	return count;
}

function indexedMatches(values) {
	let count = 0;
	for (let index = 0, adjustment = 3; index < 7; index++, adjustment += 2) {
		count += values.filter((value) => value === index + adjustment).length;
	}
	return count;
}

const rows = [
	[1, 4],
	[-2, 6],
	[3, 6],
];
console.log("fast", countMatches(rows, [5, 6]), indexedMatches([3, 9, 9, 21]));

const saved = [];
const custom = [];
custom.some = (callback) => {
	saved.push(callback);
	return callback(5);
};
console.log(
	"fallback",
	countMatches(rows, custom),
	JSON.stringify(saved.map((callback) => [callback(1), callback(6), callback(9)])),
);
console.log("fallback identities", saved[0] === saved[1], saved[1] === saved[2]);

let closed = 0;
function* trackedRows() {
	try {
		yield [1, 4];
		yield [-2, 6];
	} finally {
		closed++;
	}
}
const throwing = [];
throwing.some = (callback) => {
	saved.push(callback);
	throw new Error("stop");
};
try {
	countMatches(trackedRows(), throwing);
} catch (error) {
	console.log("abrupt fallback", error.message, closed, saved.at(-1)(5));
}

function escapingClosures(data) {
	const closures = [];
	for (const item of data) {
		closures.push(() => item);
	}
	return closures;
}
const escaping = escapingClosures([7, 8, 9]);
console.log(
	"escaped",
	JSON.stringify(escaping.map((closure) => closure())),
	escaping[0] === escaping[1],
);

function selectedReader(pick) {
	let chosen;
	for (let i = 0, entry = { index: 0 }; i < 4; entry = { index: ++i }) {
		if (i === pick) chosen = () => [i, entry];
	}
	return chosen;
}
const first = selectedReader(1);
const last = selectedReader(3);
console.log(
	"selected",
	first()[0],
	last()[1].index,
	first()[1] === first()[1],
	first()[1] === last()[1],
);

function sumLater(count, salt) {
	let sum = 0;
	for (let i = 0; i < count; i++) {
		let term = i & 15;
		const later = () => term + (sum & 7);
		term ^= salt;
		sum = (sum + later()) | 0;
	}
	return sum;
}
console.log("iteration-local call", sumLater(8, 3), sumLater(12, 11));

function savedBeforeWrite(step) {
	const reads = [];
	for (let i = 0, n = 1; i < 4; i++) {
		reads[i] = () => n;
		n += step + i;
	}
	return reads;
}
for (const step of [0, 2]) {
	console.log(
		"after publication",
		step,
		savedBeforeWrite(step)
			.map((read) => read())
			.join(","),
	);
}

function mutationsAfterFallback(data, receiver) {
	for (let item of data) {
		receiver.some((value) => value === item);
		item += 10;
	}
}
const mutable = [];
const saving = [];
saving.some = (callback) => {
	mutable.push(callback);
	return false;
};
mutationsAfterFallback([1, 2], saving);
console.log(
	"late mutation",
	JSON.stringify(mutable.map((callback, index) => callback(index + 11))),
);

function readInTDZ(data) {
	for (const item of data) {
		try {
			data.some((value) => value === later);
		} catch (error) {
			console.log("tdz", item, error.name);
		}
		const later = item;
	}
}
readInTDZ([1, 2]);

function* yieldMatches(data, values) {
	for (const item of data) {
		yield values.map((value) => value + item);
	}
}
console.log("generator", JSON.stringify([...yieldMatches([1, 2], [3, 4])]));

function* suspendedHeads() {
	const fns = [];
	for (let i = yield "init"; i < 2; i++) fns.push(() => i);
	for (let i = yield "closure init", read = () => i; i < 2; i++) {
		fns.push(() => i * 100 + read());
	}
	for (var v = yield "var init"; v < 2; v++) fns.push(() => v * 10);
	for (let i = 0; (yield "test") < 2; i++) fns.push(() => i + 20);
	for (let i = 0; i < 2; i = yield "update") fns.push(() => i + 30);
	for (let [a, b] = yield "pattern"; a < b; a++) fns.push(() => a * b);
	for (let i = yield "outer"; i < 2; i++) {
		for (let j = yield "inner"; j < 2; j++) fns.push(() => [i, j]);
	}
	return fns.map((f) => f());
}
const heads = suspendedHeads();
const sent = [undefined, 0, 0, 0, 0, 1, 5, 1, 2, [1, 3], 0, 1, 1];
console.log(
	"suspended heads",
	JSON.stringify(sent.map((value) => heads.next(value).value)),
);

function* abruptHead() {
	const fns = [];
	try {
		for (let i = yield "head"; i < 2; i++) fns.push(() => i);
	} catch (error) {
		return `caught ${error} after ${fns.length}`;
	}
	return fns.map((f) => f());
}
const returned = abruptHead();
returned.next();
const thrown = abruptHead();
thrown.next();
console.log(
	"abrupt head",
	JSON.stringify([returned.return("early"), thrown.throw("boom")]),
);

// Each protected range starts in its function's creation environment: the closures
// capture only loop bindings and the factory's counter, and a factory that runs twice
// keeps that counter in an activation scope rather than static storage.
function finallyAcrossLoopScopes(label) {
	let finalized = 0;

	function* yieldAcrossFinally() {
		try {
			const fns = [];
			for (let i = 0; i < 2; i++) {
				fns.push(() => i);
				yield i;
			}
			return fns.length;
		} finally {
			finalized++;
		}
	}
	console.log(label, "generator", JSON.stringify([...yieldAcrossFinally()]), finalized);

	function returnAcrossFinally() {
		try {
			const fns = [];
			for (let i = 0; i < 2; i++) {
				fns.push(() => i);
				if (i === 0) return fns.length;
			}
			return -1;
		} finally {
			finalized++;
		}
	}
	console.log(label, "return", returnAcrossFinally(), finalized);

	function labelsAcrossFinally() {
		const fns = [];
		const rounds = [];
		outer: for (let round = 0; round < 3; round++) {
			try {
				for (let i = 0; i < 3; i++) {
					fns.push(() => i);
					rounds.push(round);
					if (i === 1 && round === 0) continue outer;
					if (round === 1) break outer;
				}
			} finally {
				finalized++;
			}
		}
		return JSON.stringify([rounds, fns.map((f) => f())]);
	}
	console.log(label, "labels", labelsAcrossFinally(), finalized);

	function throwAcrossFinally() {
		const fns = [];
		let caught;
		try {
			for (let i = 0; i < 3; i++) {
				fns.push(() => i);
				if (i === 1) throw new Error(`stop ${i}`);
			}
		} catch (error) {
			caught = error.message;
		} finally {
			finalized++;
		}
		return JSON.stringify([caught, fns.map((f) => f())]);
	}
	console.log(label, "throw", throwAcrossFinally(), finalized);

	function finallyOverridesReturn() {
		const fns = [];
		try {
			for (let i = 0; i < 3; i++) {
				fns.push(() => i * 2);
				if (i === 1) return "body";
			}
		} finally {
			finalized++;
			return JSON.stringify(fns.map((f) => f()));
		}
	}
	console.log(label, "finally return", finallyOverridesReturn(), finalized);

	function* nestedFinally() {
		const fns = [];
		try {
			try {
				for (let i = 0; i < 3; i++) {
					fns.push(() => i);
					if (i === 2) return fns.length;
					yield i;
				}
			} finally {
				finalized++;
				fns.push(() => "inner");
			}
		} finally {
			finalized++;
			fns.push(() => "outer");
		}
	}
	console.log(label, "nested", JSON.stringify([...nestedFinally()]), finalized);
	const closedEarly = nestedFinally();
	closedEarly.next();
	console.log(
		label,
		"nested return",
		JSON.stringify(closedEarly.return("early")),
		finalized,
	);
}
finallyAcrossLoopScopes("first");
finallyAcrossLoopScopes("second");

// Closures over one per-iteration binding and one binding of the enclosing call.
const runtimeCount = Date.now() > 0 ? 4 : 0;
function blockAndCallOwners(count, base) {
	const pick = base % 3;
	const later = [];
	for (let index = 0; index < count; index++) {
		later.push(() => index * 10 + pick);
		if (index === 1) index += 1;
		later.push(() => index * 10 + pick);
	}
	return later.map((callback) => callback());
}
function blockAndCallOwnersInHeads(count, base) {
	const pick = base % 5;
	const later = [];
	for (
		let index = 0;
		later.push(() => index + pick * 100), index < count;
		later.push(() => index - pick), index++
	) {
		later.push(() => index * pick);
	}
	return later.map((callback) => callback());
}
function openOwnerChain(base) {
	let outer = base;
	const bump = () => outer++;
	return (count) => {
		const offset = bump();
		const later = [];
		for (let index = 0; index < count; index++) later.push(() => index + offset);
		return later.map((callback) => callback());
	};
}
const fromOpenChain = openOwnerChain(runtimeCount * 5);
console.log(
	"block and call owners",
	JSON.stringify(blockAndCallOwners(runtimeCount, runtimeCount * 7)),
	JSON.stringify(blockAndCallOwners(runtimeCount + 1, runtimeCount * 7 + 1)),
	JSON.stringify(blockAndCallOwnersInHeads(runtimeCount - 1, runtimeCount * 3)),
	JSON.stringify(fromOpenChain(runtimeCount - 1)),
	JSON.stringify(fromOpenChain(runtimeCount - 2)),
);

// Closures over per-iteration bindings and bindings of two nested calls. The first
// nested call directly follows its parent; the last follows other functions, and
// its closures span two loop scopes.
function blockAndNestedCallOwners(count, base) {
	let total = base;
	function sum(limit) {
		const pick = total % 3;
		const later = [];
		for (let index = 0; index < limit; index++) {
			later.push(() => (total += index) * 10 + pick);
		}
		return later.map((callback) => callback());
	}
	const peek = () => total;
	function grid(limit) {
		const step = peek() % 4;
		const later = [];
		for (let row = 0; row < limit; row++) {
			for (let column = 0; column < limit; column++) {
				later.push(() => row * 100 + column * 10 + step + total);
			}
		}
		total++;
		return later.map((callback) => callback());
	}
	return [sum(count), sum(count - 1), grid(count - 1)];
}
console.log(
	"block and nested call owners",
	JSON.stringify(blockAndNestedCallOwners(runtimeCount, runtimeCount * 11)),
	JSON.stringify(blockAndNestedCallOwners(runtimeCount - 1, runtimeCount * 13)),
);

async function awaitedHeads() {
	const fns = [];
	for (let i = await 0; i < 2; i++) fns.push(() => i);
	for (let i = 0; i < (await 2); i = await (i + 1)) fns.push(() => i * 10);
	for (let [a, b] = await [1, 3]; a < b; a++) fns.push(() => a + b);
	return fns.map((f) => f());
}
async function* asyncSuspendedHead() {
	const fns = [];
	for (let i = yield "head"; i < (await 2); i++) fns.push(() => i);
	return fns.map((f) => f());
}
function asyncReaders(count) {
	const readers = [];
	for (let i = 0; i < count; i++)
		readers.push(async () => {
			await 0;
			return i;
		});
	return readers;
}
function generatorReaders(count) {
	const readers = [];
	for (let i = 0; i < count; i++)
		readers.push(function* () {
			yield i;
			yield i * 10;
		});
	return readers;
}
function nestedReaders(count) {
	const readers = [];
	for (let i = 0; i < count; i++) readers.push(() => () => i);
	return readers;
}
function nestedWriters(count) {
	const writers = [];
	for (let i = 0; i < count; i++) writers.push(() => () => ++i);
	return writers;
}
const nested = nestedReaders(3);
const writers = nestedWriters(2);
console.log(
	"nested readers",
	nested[2]()(),
	nested[0]()(),
	nested[1]()(),
	writers[0]()(),
	writers[0]()(),
	writers[1]()(),
);
const interleaved = generatorReaders(3).map((reader) => reader());
console.log(
	"generator readers",
	interleaved[2].next().value,
	interleaved[0].next().value,
	interleaved[2].next().value,
	interleaved[1].next().value,
	interleaved[0].next().value,
);
(async () => {
	const pending = asyncReaders(3);
	const late = pending[2]();
	const early = pending[0]();
	console.log("async readers", await pending[1](), await early, await late);
	console.log("awaited heads", JSON.stringify(await awaitedHeads()));
	const generator = asyncSuspendedHead();
	await generator.next();
	console.log("async generator head", JSON.stringify(await generator.next(0)));
})();
