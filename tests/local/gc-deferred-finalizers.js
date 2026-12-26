// Minors leave the finalizers of dead owners for later safepoints. This drives every
// kind of owner through many minors while live objects keep using what the dead ones
// shared: storage pinned by abandoned Map and Set iterators, cons strings walked by
// abandoned string iterators, suspended generators, buffers, captured stacks, and
// prototypes whose inline caches must be invalidated before their cells are reused.

let passed = 0;
function ok(name, cond) {
	if (!cond) {
		console.log("FAIL " + name);
		throw new Error("FAIL " + name);
	}
	passed++;
}

const ROUNDS = 400;

function pinnedCollectionStorage() {
	const map = new Map();
	const set = new Set();
	let expected = 0;
	for (let round = 0; round < ROUNDS; round++) {
		for (let i = 0; i < 8; i++) {
			map.set(round * 8 + i, { round, i });
			set.add("k" + (round * 8 + i));
		}
		// Abandoned mid-iteration: each pins the current storage until it is finalized.
		const mapIterator = map.entries();
		mapIterator.next();
		const setIterator = set.values();
		setIterator.next();
		for (let i = 0; i < 4; i++) {
			map.delete(round * 8 + i);
			set.delete("k" + (round * 8 + i));
		}
		// Short-lived collections that own storage and die young.
		const scratch = new Map([
			[round, [round]],
			[round + 1, "x" + round],
		]);
		const scratchSet = new Set([round, "y" + round]);
		expected += scratch.size + scratchSet.size;
	}
	let sum = 0;
	for (const [key, value] of map) sum += key + value.i;
	let count = 0;
	for (const key of set) if (key.startsWith("k")) count++;
	return (
		map.size === ROUNDS * 4 && count === ROUNDS * 4 && sum > 0 && expected === ROUNDS * 4
	);
}

function consStringIteration() {
	let live = "";
	let total = 0;
	for (let round = 0; round < ROUNDS; round++) {
		let text = "r" + round;
		for (let i = 0; i < 20; i++) text = text + "-" + i;
		const iterator = text[Symbol.iterator]();
		for (let i = 0; i < 5; i++) iterator.next();
		live = live + text.slice(0, 3);
		for (const ch of text) total += ch.length;
	}
	let walked = 0;
	for (const ch of live) walked += ch.length;
	return walked === live.length && total > 0;
}

function* counter(limit, payload) {
	const held = { payload, items: new Array(16).fill(payload) };
	for (let i = 0; i < limit; i++) yield held.items[i % 16] + i;
}

function abandonedGenerators() {
	const live = [];
	let sum = 0;
	for (let round = 0; round < ROUNDS; round++) {
		const generator = counter(100, round);
		sum += generator.next().value;
		if (round % 50 === 0) live.push(generator);
	}
	let resumed = 0;
	for (const generator of live) resumed += generator.next().value;
	return (
		sum === (ROUNDS * (ROUNDS - 1)) / 2 &&
		resumed === live.reduce((a, _, i) => a + i * 50 + 1, 0)
	);
}

function buffersAndViews() {
	const keep = [];
	let checksum = 0;
	for (let round = 0; round < ROUNDS; round++) {
		const buffer = new ArrayBuffer(512 + (round % 7) * 64);
		const bytes = new Uint8Array(buffer);
		bytes.fill(round & 0xff);
		const words = new Float64Array(64);
		words[3] = round;
		checksum += bytes[17] + words[3];
		if (round % 40 === 0) keep.push(bytes);
	}
	let kept = 0;
	for (let i = 0; i < keep.length; i++)
		kept += keep[i][100] === ((i * 40) & 0xff) ? 1 : 0;
	return kept === keep.length && checksum > 0;
}

function capturedStacks() {
	let lines = 0;
	let kept;
	for (let round = 0; round < ROUNDS; round++) {
		const message = "captured stack " + round + ".";
		const error = new Error(message);
		const stack = error.stack;
		if (typeof stack === "string" && stack.includes(message)) lines++;
		if (round === ROUNDS / 2) kept = error;
	}
	return (
		lines === ROUNDS &&
		kept.message === "captured stack " + ROUNDS / 2 + "." &&
		typeof kept.stack === "string" &&
		kept.stack.includes(kept.message)
	);
}

function readThroughPrototype(object) {
	return object.value + object.extra;
}

function dyingPrototypes() {
	let sum = 0;
	for (let round = 0; round < ROUNDS; round++) {
		const prototype = { value: round, extra: 1 };
		for (let i = 0; i < 3; i++) sum += readThroughPrototype(Object.create(prototype));
		// Many properties move later ones into an owned overflow table.
		const wide = {};
		for (let i = 0; i < 40; i++) wide["p" + i] = i;
		sum += wide.p39 - 39;
	}
	return sum === 3 * ((ROUNDS * (ROUNDS - 1)) / 2 + ROUNDS);
}

// Wrappers start owning nothing and own storage only once properties, an overflow
// table or a prototype role give them some.
function dyingPrimitiveWrappers() {
	let sum = 0;
	let expected = 0;
	let kept;
	for (let round = 0; round < ROUNDS; round++) {
		const text = new String("w" + round);
		text.extra = round;
		const number = new Number(round);
		for (let i = 0; i < 40; i++) number["p" + i] = i;
		const flag = new Boolean(round & 1);
		sum += readThroughPrototype(Object.create(text, { value: { value: 1 } }));
		sum += text.length + number.p39 + (flag.valueOf() ? 1 : 0) + new String("").length;
		expected += 1 + round + ("w" + round).length + 39 + (round & 1);
		if (round === ROUNDS / 2) kept = text;
	}
	return (
		sum === expected && kept.extra === ROUNDS / 2 && String(kept) === "w" + ROUNDS / 2
	);
}

// Proxies, dates, bound functions, arguments objects and views also start owning
// nothing; properties, an overflow table or a prototype role give them storage.
function dyingExoticObjects() {
	let sum = 0;
	let expected = 0;
	let kept;
	for (let round = 0; round < ROUNDS; round++) {
		const proxy = new Proxy({ value: round, extra: 1 }, {});
		sum += readThroughPrototype(Object.create(proxy));
		const pair = Proxy.revocable({ value: round }, {});
		sum += pair.proxy.value;
		pair.revoke();
		const date = new Date(round);
		date.extra = round;
		const bound = readThroughPrototype.bind(null);
		for (let i = 0; i < 40; i++) bound["p" + i] = i;
		const args = (function () {
			arguments.extra = round;
			return arguments;
		})(round);
		const bytes = new Uint8Array(4);
		bytes.extra = round;
		const view = new DataView(bytes.buffer);
		view.extra = 1;
		sum += readThroughPrototype(Object.create(view, { value: { value: round } }));
		sum += date.extra + bound.p39 + args[0] + args.extra + bytes.extra;
		expected += 7 * round + 41;
		if (round === ROUNDS / 2) kept = { proxy, date, bound, args, view };
	}
	return (
		sum === expected &&
		kept.proxy.value === ROUNDS / 2 &&
		kept.date.extra === ROUNDS / 2 &&
		kept.bound.p0 === 0 &&
		kept.args.extra === ROUNDS / 2 &&
		kept.view.byteLength === 4
	);
}

ok("pinned collection storage", pinnedCollectionStorage());
ok("cons string iteration", consStringIteration());
ok("abandoned generators", abandonedGenerators());
ok("buffers and views", buffersAndViews());
ok("captured stacks", capturedStacks());
ok("dying prototypes", dyingPrototypes());
ok("dying primitive wrappers", dyingPrimitiveWrappers());
ok("dying exotic objects", dyingExoticObjects());
console.log("gc-deferred-finalizers PASS " + passed + "/" + passed);
