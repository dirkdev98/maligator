function sumAndWait(view, count, slot, expected, sum) {
	for (let i = 0; i < count; i++) sum += view[i];
	return [sum.toString(), Atomics.wait(view, slot, expected, 0)];
}

function updateAndNotify(view, count, slot) {
	for (let i = 0; i < count; i++) view[i] = view[i] * 0.5 + 1;
	return Atomics.notify(view, slot, 1);
}

function report(view, count, slot, expected = 0, sum = 0) {
	try {
		const result =
			process.env.ATOMIC_REGION === "wait"
				? sumAndWait(view, count, slot, expected, sum)
				: updateAndNotify(view, count, slot);
		console.log(JSON.stringify(result), String(view[0]));
	} catch (error) {
		console.log(error.name, String(view[0]));
	}
}

const shared = new Int32Array(new SharedArrayBuffer(16));
shared.set([-9, 2, 5, 7]);
report(shared, 4, 0);
report(shared, 4, 4);
report(new Int32Array([-9, 2, 5, 7]), 4, 0);
report(new Float64Array([-9, 2, 5, 7]), 4, 0);

const detached = new Int32Array([3, 5]);
detached.buffer.transfer();
report(detached, 2, 0);

if (process.env.ATOMIC_REGION === "wait") {
	const big = new BigInt64Array(new SharedArrayBuffer(16));
	big.set([3n, 5n]);
	report(big, 2, 0, 0n, 0n);
}
