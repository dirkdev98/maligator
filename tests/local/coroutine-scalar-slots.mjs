async function parity(x, gate) {
	const bit = x & 1;
	await gate;
	return bit;
}

async function mixed(x, gate) {
	const value = x | 0;
	const bit = value & 1;
	await gate;
	const payload = Object.create(null);
	payload.value = value;
	await secondGate;
	return payload.value + bit;
}

function* boxedEntry(payload) {
	const value = payload.value | 0;
	yield 0;
	return value;
}

let release;
const gate = new Promise((resolve) => {
	release = resolve;
});
let releaseSecond;
const secondGate = new Promise((resolve) => {
	releaseSecond = resolve;
});
const results = [];
const generators = [];
for (let i = 0; i < 32; i++) {
	results.push(parity(i, gate), mixed(i, gate));
	generators.push(boxedEntry({ value: i }));
}
globalThis.__mal_collect_garbage?.();
for (const generator of generators) generator.next();
globalThis.__mal_collect_garbage?.();
release();
queueMicrotask(() => {
	globalThis.__mal_collect_garbage?.();
	releaseSecond();
});

Promise.all(results).then((values) => {
	for (let i = 0; i < generators.length; i++) {
		const bit = i & 1;
		if (
			values[2 * i] !== bit ||
			values[2 * i + 1] !== i + bit ||
			generators[i].next().value !== i
		) {
			throw new Error("Incorrect coroutine snapshot at " + i);
		}
	}
	console.log("coroutine-scalar-slots PASS");
});
