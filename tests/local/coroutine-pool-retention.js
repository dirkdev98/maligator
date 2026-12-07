const gc = globalThis.__mal_collect_garbage;
if (typeof gc !== "function") {
	throw new Error("coroutine-pool-retention requires MAL_HOST_GC=1");
}

function* smallFrame() {
	yield arguments;
}

function abandonBatch(count) {
	for (let i = 0; i < count; i++) smallFrame(i);
}

// Suspended-start owns the argument slice even with no register spills.
const live = smallFrame({ value: 42 });
abandonBatch(5000);
gc();
gc();
if (live.next().value[0].value !== 42) throw new Error("suspended argument");
abandonBatch(5000);

console.log("coroutine-pool-retention PASS");
