// Loops of async functions and generators, where other code changes what they go over while
// the function is suspended.

const calls = [];
const counted = (name, value) => ({
	valueOf() {
		calls.push(name);
		return value;
	},
});

function total(values) {
	let sum = 0;
	for (let index = 0; index < values.length; index++) sum += values[index];
	return sum;
}

/** Suspends before, between and after loops that don't. */
async function rounds(values, change) {
	let sum = 0;
	const seen = [];
	for (let round = 0; round < 4; round++) {
		for (let index = 0; index < values.length; index++) sum += values[index];
		seen.push(sum);
		await change(round);
	}
	for (let index = values.length - 1; index >= 0; index--) sum -= values[index];
	await null;
	return [sum, ...seen];
}

/** Computes with a value from before a loop in it and after the function resumes. */
async function offsets(values, options, gate) {
	const { offset } = options;
	let sum = 0;
	for (let index = 0; index < values.length; index++) sum += values[index] * 2 + offset;
	await gate;
	const later = offset + sum;
	for (let index = 0; index < values.length; index++) sum += values[index] + offset;
	return [later, sum];
}

/** Suspends in the loop itself, around one that doesn't. */
async function nested(rows) {
	const sums = [];
	for (let at = 0; at < rows.length; at++) {
		const row = await rows[at];
		let sum = 0;
		for (let index = 0; index < row.length; index++) {
			row[index] = row[index] + at;
			sum += row[index];
		}
		sums.push(sum);
	}
	return sums;
}

function* running(values) {
	let sum = 0;
	try {
		for (;;) {
			for (let index = 0; index < values.length; index++) sum += values[index];
			sum += yield sum;
		}
	} finally {
		for (let index = 0; index < values.length; index++) sum -= values[index];
		yield ["closed", sum];
	}
}

async function* batches(values, size) {
	for (let start = 0; start < values.length; start += size) {
		let sum = 0;
		const end = Math.min(start + size, values.length);
		for (let index = start; index < end; index++) sum += values[index];
		yield sum;
		await null;
	}
}

/** Leaves a loop by an error, and goes over the same values when it resumes in the handler. */
async function caught(values, limit) {
	let sum = 0;
	try {
		for (let index = 0; index < values.length; index++) {
			sum += values[index];
			if (sum > limit) throw new RangeError(`past ${limit} at ${index}`);
		}
	} catch (error) {
		await null;
		const [, frame] = error.stack.split("\n");
		for (let index = 0; index < values.length; index++) sum -= values[index];
		return [sum, error.message, /loops-in-coroutines.mjs:\d+:\d+/.exec(frame)[0]];
	} finally {
		await null;
		sum = -1;
	}
	return sum;
}

class Point {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}

async function moves(points, origin, change) {
	for (let round = 0; round < 3; round++) {
		for (let index = 0; index < points.length; index++) {
			points[index].x += origin.x;
			points[index].y = points[index].x + origin.y;
		}
		await change(round);
	}
	return points.map(({ x, y }) => [x, y]);
}

const list = () => Array.from({ length: 40 }, (_, index) => (index * 7) % 11);
const show = (name, value) =>
	console.log(
		name,
		JSON.stringify(value, (_, item) =>
			typeof item === "bigint"
				? `${item}n`
				: typeof item === "number" && (!Number.isFinite(item) || Object.is(item, -0))
					? `number ${Object.is(item, -0) ? "-0" : item}`
					: item,
		),
		calls.splice(0).join(),
	);

/** What other code makes of the values between two rounds. */
const changes = {
	nothing: () => {},
	text: (values, round) => round === 1 && (values[20] = "text"),
	object: (values, round) => round === 1 && (values[7] = counted("object", 5)),
	hole: (values, round) => round === 0 && delete values[3],
	inherited: (values, round) => {
		if (round === 0) delete values[3];
		if (round === 1)
			Object.setPrototypeOf(values, { __proto__: Array.prototype, 3: 100 });
	},
	getter: (values, round) =>
		round === 2 &&
		Object.defineProperty(values, 5, {
			get() {
				calls.push("getter");
				values.length = 10;
				return 1;
			},
		}),
	shorter: (values) => (values.length -= 5),
	longer: (values) => values.push(1, 2, 3),
	fractions: (values, round) => (values[round] = 0.5),
	large: (values, round) => (values[round] = 2 ** 31 - 1),
	huge: (values, round) => (values[round] = 2 ** 53),
	negativeZero: (values) => values.fill(-0),
	notANumber: (values, round) => round === 2 && (values[39] = Number.NaN),
	bigints: (values, round) => round === 3 && values.fill(2n),
};
for (const [name, change] of Object.entries(changes)) {
	const values = list();
	try {
		const result = await rounds(values, async (round) => change(values, round));
		show(name, result);
	} catch (error) {
		show(name, `${error.name}: ${error.message}`);
	}
}

for (const [name, view] of [
	["bytes", new Uint8Array(list())],
	["doubles", new Float64Array(list())],
	["words", new Int32Array(list())],
]) {
	const buffer = view.buffer;
	const result = await rounds(view, async (round) => {
		if (round === 1) view.fill(255);
		if (round === 2) structuredClone(buffer, { transfer: [buffer] });
	});
	show(name, result);
}

for (const offset of [1, 0.25, "text", 2 ** 31, null, undefined, counted("offset", 3)]) {
	const values = list();
	const gate = Promise.resolve().then(() => (values[0] = 9));
	show("offset", await offsets(values, { offset }, gate));
}
await offsets([1, 2], { offset: 1n }, null).catch(({ message }) =>
	show("mixed", message),
);

show(
	"nested",
	await nested([
		[1, 2, 3],
		Promise.resolve([0.5, 1.5]),
		["a", 1],
		new Uint8Array(3).fill(254),
	]),
);

{
	const values = list();
	const sums = running(values);
	const seen = [sums.next().value, sums.next(1).value];
	values[0] = "text";
	seen.push(sums.next(2).value, sums.next(3).value.length);
	values[0] = 0;
	seen.push(sums.return(4).value, sums.next().value);
	show("generator", seen);
	const thrown = running([1, 2, 3]);
	thrown.next();
	show("thrown", thrown.throw(new Error("stop")).value);
}

{
	const values = list();
	const seen = [];
	for await (const sum of batches(values, 7)) {
		seen.push(sum);
		if (seen.length === 2) values[16] = "text";
		if (seen.length === 4) values.length = 30;
	}
	show("batches", seen);
}

show("caught", await caught(list(), 50));
show("not caught", await caught(list(), 5000));

{
	const points = Array.from({ length: 6 }, (_, index) => new Point(index, 0));
	const origin = new Point(1, 2);
	const result = await moves(points, origin, async (round) => {
		if (round === 0) {
			points[2] = { y: 1, x: "x" };
			Object.defineProperty(points[3], "x", {
				get: () => 7,
				set: (value) => calls.push(`set ${value}`),
			});
		}
		if (round === 1) origin.x = 0.5;
	});
	show("moves", result);
}

{
	const values = list();
	const running = Array.from({ length: 5 }, (_, at) =>
		rounds(values, async (round) => {
			values[at * 3 + round] = at;
		}),
	);
	show("interleaved", await Promise.all(running));
	show("total", total(values));
}
