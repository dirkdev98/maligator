function same(actual, expected) {
	if (!Object.is(actual, expected)) throw new Error("Number changed across suspension");
}

async function phases(input, gate) {
	const number = +input;
	await gate;
	same(number, input);
	const object = Object.create({ input, gate });
	await gate;
	same(object.input, input);
	same(object.gate, gate);
}

async function retained(input) {
	const number = +input;
	await 0;
	await 1;
	return number;
}

async function reject(input) {
	const number = +input;
	try {
		try {
			await Promise.reject("expected rejection");
		} finally {
			same(number, input);
		}
	} catch (error) {
		if (error !== "expected rejection") throw error;
		same(number, input);
		return;
	}
	throw new Error("rejected await resumed normally");
}

function* yields(input) {
	const number = +input;
	yield "parked";
	return number;
}

async function run() {
	const values = [
		NaN,
		-0,
		+0,
		Infinity,
		-Infinity,
		Number.MIN_VALUE,
		-Number.MIN_VALUE,
		-2147483649,
		-2147483648,
		2147483647,
		2147483648,
	];
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const parked = values.map((value) => phases(value, gate));
	const generators = values.map((value) => yields(value));
	for (const iterator of generators) same(iterator.next().value, "parked");
	if (typeof gc === "function") gc();
	release();
	await Promise.all(parked);
	for (let i = 0; i < values.length; i++) {
		same(generators[i].next().value, values[i]);
		same(await retained(values[i]), values[i]);
		await reject(values[i]);
	}
	console.log("coroutine-number-spills PASS");
}

run().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
