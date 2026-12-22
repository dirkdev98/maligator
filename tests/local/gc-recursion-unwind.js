// A deep recursion that allocates on its way out reaches no function entry and no
// loop header until the outermost call returns, so its returns have to collect.

const collections = globalThis.__mal_gc_collections;
if (typeof collections !== "function") {
	throw new Error("gc-recursion-unwind requires MAL_GC_STATS=1 and MAL_GC_CONTROL=1");
}

const DEPTH = 1500;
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

for (const [name, run] of [
	["direct calls", () => direct(DEPTH)],
	["method calls", () => new Walker().walk(DEPTH)],
]) {
	const before = collections();
	const result = run();
	const collected = collections() - before;
	if (result.depth !== DEPTH + 1) throw new Error(`${name} returned ${result.depth}`);
	// The frames allocate about 240 MB, all of it garbage; one collection can be a
	// request that was already waiting for the outermost entry.
	if (collected < 4) throw new Error(`${name} ran ${collected} collections`);
}

console.log("gc-recursion-unwind PASS 2/2");
