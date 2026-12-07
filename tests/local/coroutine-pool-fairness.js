const gc = globalThis.__mal_collect_garbage;
if (typeof gc !== "function") {
	throw new Error("coroutine-pool-fairness requires MAL_HOST_GC=1");
}

function* sizedFrame() {
	yield arguments;
	return arguments.length;
}

function abandonBatch(count, values) {
	const pending = [];
	for (let i = 0; i < count; i++) pending.push(sizedFrame(...values));
	for (const generator of pending) {
		const first = generator.next();
		const last = values.length - 1;
		if (
			first.done ||
			first.value.length !== values.length ||
			first.value[last] !== values[last]
		)
			throw new Error("sized frame");
	}
}

// Fill the retained-byte budget from one argument-buffer class, then introduce
// a second class twice. Its second batch must reuse buffers instead of remaining
// permanently excluded by the first class.
abandonBatch(2200, new Array(64).fill(1));
gc();
gc();
abandonBatch(64, new Array(128).fill(2));
gc();
gc();
abandonBatch(64, new Array(128).fill(3));
gc();
gc();

console.log("coroutine-pool-fairness PASS");
