// A deep recursion that allocates on its way out reaches no function entry and no
// loop header until the outermost call returns, so its returns have to collect.

const collections = globalThis.__mal_gc_collections;
if (typeof collections !== "function") {
	throw new Error("gc-recursion-unwind requires MAL_GC_STATS=1 and MAL_GC_CONTROL=1");
}

const DEPTH = 1500;
/** Native code calls these activations, which takes more stack than a compiled call. */
const NESTED_DEPTH = 500;
const WIDTH = 20_000;

function direct(depth) {
	const inner = depth === 0 ? { depth: 0 } : direct(depth - 1);
	const garbage = new Array(WIDTH).fill(depth);
	return { depth: inner.depth + garbage.length / WIDTH };
}

class Walker {
	walk(depth) {
		const inner = depth === 0 ? { depth: 0 } : this.walk(depth - 1);
		const garbage = new Array(WIDTH).fill(depth);
		return { depth: inner.depth + garbage.length / WIDTH };
	}
}

/**
 * Nests `link` around `innermost`. In the rows that use it, an activation enters the
 * next one and makes its garbage through one kind of operation that is no call. The
 * garbage comes from a builtin, because an entry of compiled code would collect it.
 */
function nested(link, innermost) {
	let outermost = innermost;
	for (let depth = 0; depth < NESTED_DEPTH; depth++) outermost = link(outermost);
	return outermost;
}

const { slice } = Array.prototype;
const itself = Object.prototype.valueOf;
/** Converting it to a primitive joins its elements. */
const wide = new Array(WIDTH).fill("wide text");
wide.charCodeAt = slice;
Object.defineProperty(wide, "copy", { get: slice });
/** An iterator whose steps copy its elements. */
const wideSteps = new Array(WIDTH).fill(1);
wideSteps[Symbol.iterator] = itself;
wideSteps.next = slice;
/** An iterator that yields itself. */
const endless = { [Symbol.iterator]: itself, next: itself };
endless.value = endless;

const charCodeAtMethod = (inner) => ({
	charCodeAt(at) {
		const unit = inner.charCodeAt(at);
		wide.charCodeAt(at);
		return unit;
	},
});
const increment = (inner) => ({
	valueOf() {
		let value = inner;
		value++;
		let garbage = wide;
		garbage++;
		return value;
	},
});
const substitution = (inner) => ({
	toString() {
		const text = `${inner}`;
		`${wide}`;
		return text;
	},
});
const getter = (inner) => ({
	get innermost() {
		// Destructuring it would check for null and undefined, which is one more operation.
		const found = inner.innermost;
		wide.copy;
		return found;
	},
});
const addition = (inner) => ({
	valueOf() {
		const text = inner + "";
		wide + "";
		return text;
	},
});
const destructuring = (inner) => ({
	[Symbol.iterator]() {
		const [iterator] = inner;
		const [garbage] = wideSteps;
		return iterator;
	},
});

for (const [name, expected, run] of [
	["direct calls", DEPTH + 1, () => direct(DEPTH).depth],
	["method calls", DEPTH + 1, () => new Walker().walk(DEPTH).depth],
	["methods named charCodeAt", 66, () => nested(charCodeAtMethod, "B").charCodeAt(0)],
	[
		"increments",
		NESTED_DEPTH + 1,
		() => {
			let value = nested(increment, 0);
			return ++value;
		},
	],
	["substitutions", "end", () => `${nested(substitution, "end")}`],
	["getters", "end", () => nested(getter, { innermost: "end" }).innermost],
	["additions", "end", () => nested(addition, "end") + ""],
	[
		"destructuring",
		endless,
		() => {
			const [iterator] = nested(destructuring, endless);
			return iterator;
		},
	],
]) {
	const before = collections();
	const result = run();
	const collected = collections() - before;
	if (result !== expected) throw new Error(`${name} returned ${String(result)}`);
	// The frames of a row allocate at least 80 MB, all of it garbage; one collection can
	// be a request that was already waiting for the outermost entry.
	if (collected < 4) throw new Error(`${name} ran ${collected} collections`);
}

console.log("gc-recursion-unwind PASS 8/8");
