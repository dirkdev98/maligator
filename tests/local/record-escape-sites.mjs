// Records that escape only where a function returns or awaits them, so Core creates
// them at those sites. Inputs come from argv so Core cannot fold them.
const seed = process.argv.length;

function pick(value, flag) {
	const record = { value };
	if (flag) return record;
	return record.value;
}

async function* counted(value) {
	const record = { n: value };
	record.n++;
	return record;
}

// The `finally` runs after the returned record is awaited and must update it.
async function* finalized(value) {
	const record = { n: value };
	try {
		return record;
	} finally {
		record.n = -1;
	}
}

async function looped(value, rounds) {
	const record = { n: value };
	for (let i = 0; i < rounds; i++) {
		await record;
		record.n++;
	}
	return record.n;
}

const symbol = Symbol("input");
console.log("pick", pick(seed, true).value === seed, pick(seed, false) === seed);
console.log("pick symbol", pick(symbol, true).value === symbol);
const counted_ = await counted(seed).next();
console.log("counted", counted_.value.n - seed, counted_.done);

// Awaiting the returned record looks up `then` on the record as it is at the await.
let thenReceiver;
Object.defineProperty(Object.prototype, "then", {
	configurable: true,
	get() {
		if (this.n !== undefined) thenReceiver = this;
		return undefined;
	},
});
const observed = await counted(seed).next();
delete Object.prototype.then;
console.log("then", thenReceiver === observed.value, thenReceiver.n - seed);

console.log("finalized", (await finalized(seed).next()).value.n);
console.log("looped", (await looped(seed, 3)) - seed);
