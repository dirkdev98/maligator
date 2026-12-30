// Accesses to one typed array that follow each other, with something in between that takes its
// memory, moves its end or throws. Whatever ran, the next access finds the array as it is.
const lines = [];
const log = (name, value) => lines.push(`${name}: ${value}`);
const attempt = (name, run) => {
	try {
		log(name, run());
	} catch (error) {
		log(name, `${error.name}`);
	}
};

const detach = (array) => structuredClone(array.buffer, { transfer: [array.buffer] });
const filled = (size) => Uint32Array.from({ length: size }, (_, index) => index * 7 + 1);
const resizable = (size) => {
	const array = new Uint32Array(new ArrayBuffer(size * 4, { maxByteLength: size * 8 }));
	for (let index = 0; index < size; index++) array[index] = index * 7 + 1;
	return array;
};

const make = (kind, size) => (kind === "fixed" ? filled(size) : resizable(size));

function straight(from, between) {
	const first = (from[0] ^ from[1]) + (from[2] ^ from[3]) + from[4] * 3 - from[1];
	between(from);
	const second = (from[0] ^ from[1]) + (from[2] ^ from[3]) + from[4] * 3 - from[1];
	return `${first} ${second}`;
}

function insideLoop(from, turns, between) {
	let sum = 0;
	for (let turn = 0; turn < turns; turn++) {
		sum += (from[0] ^ from[1]) + from[2] * from[3];
		if (turn === 3) between(from);
		sum += from[turn & 7] - from[4];
	}
	return sum;
}

function throughGetter(from, other) {
	const first = from[0] * from[1] + from[2] - ((from[3] ^ from[0]) + from[1] * 2);
	const read = other.value;
	return `${first} ${read} ${from[0] * from[1] + from[2] - ((from[3] ^ from[0]) + from[1] * 2)}`;
}

function throughElement(from, others) {
	let sum = from[0] * 2 + from[1] * 3 + from[2] * 4 + from[3] * 5;
	sum += others[0] === undefined ? 1 : 2;
	return sum + from[0] * 2 + from[1] * 3 + from[2] * 4 + from[3] * 5;
}

function throughSum(from, left, right) {
	const before = from[0] * from[1] - from[2] - ((from[3] ^ from[1]) + from[0] * 2);
	const sum = left + right;
	return `${before} ${sum} ${from[0] * from[1] - from[2] - ((from[3] ^ from[1]) + from[0] * 2)}`;
}

function storesObject(into, value) {
	into[0] = into[1] * 2 + into[2] - ((into[3] ^ into[0]) + into[1] * 5);
	into[1] = value;
	into[2] = into[0] * 2 + into[1] - ((into[3] ^ into[2]) + into[1] * 5);
	return `${into[0]} ${into[1]} ${into[2]}`;
}

function caught(from, between) {
	let sum = 0;
	try {
		sum += from[0] * from[1] + from[2] - ((from[3] ^ from[0]) + from[1] * 2);
		between(from);
		sum += from[0] * from[1] + from[2] - ((from[3] ^ from[0]) + from[1] * 2);
	} catch {
		sum += (from[0] === undefined ? 100 : from[0] * 10) + from[1] * 2 + from[2] * 3;
	}
	return sum;
}

function* stepped(from) {
	let sum = from[0] * from[1] + from[2] - ((from[3] ^ from[0]) + from[1] * 2);
	sum += (yield sum) + from[0] * from[1] + from[2] - ((from[3] ^ from[0]) + from[1] * 2);
	yield sum;
	return `${from[0]} ${from[1]} ${from[2]}`;
}

function rounds(state, words, turns) {
	let left = state[0] | 0;
	let right = state[1] | 0;
	for (let turn = 0; turn < turns; turn++) {
		const word = words[turn & 15] ^ words[(turn + 3) & 15];
		if ((turn & 4) !== 0) words[turn & 15] = (word >>> 1) + left + 2 ** 33;
		left = (left ^ (right << 5) ^ word) | 0;
		right = (right + words[(turn + 9) & 15] + left) | 0;
	}
	state[0] += left;
	state[1] += right;
	return `${state[0]} ${state[1]}`;
}

function past(from, into, first, count) {
	let missing = 0;
	for (let index = first; index < first + count; index++) {
		if (from[index] === undefined) missing++;
		else into[index] = ((from[index] * 2 + from[index]) ^ from[index]) - into[index];
		into[index + 1] = index * 3;
	}
	return `${missing} ${into[0]} ${into[1]} ${into[into.length - 1]} ${into.length}`;
}

function nested(from, into, rows, columns, between) {
	let sum = 0;
	for (let row = 0; row < rows; row++) {
		for (let column = 0; column < columns; column++) {
			into[column] = from[row * columns + column] * 3 + into[column];
			sum = (sum + into[column] * from[column]) % 1000003;
		}
		if (row === 1) between(from);
	}
	return sum;
}

function either(flag, one, other) {
	const from = flag ? one : other;
	let sum = 0;
	for (let index = 0; index < 4; index++) {
		if (flag) sum += one[index] * one[0] + one[1];
		else sum += other[index] * other[0] - other[1];
		sum += from[index] | 0;
	}
	return sum;
}

// An array that the function makes itself is looked at once also where nothing guesses.
const seeded = (own) => {
	for (let index = 0; index < own.length; index++) own[index] = index * 7 + 1;
};

function handled(key, take) {
	const own = new Uint32Array(8);
	take(own);
	own[0] = own[1] * 2 + own[2] * 3 + own[3];
	try {
		own[key] = 4;
		return `${own[0]} ${own[1]} ${own[4]}`;
	} catch {
		own[1] = 0x41414141;
		own[2] = 0x42424242;
		return `${own[0]} ${own[1]} ${own[2]} ${own.length}`;
	}
}

function handledInLoop(key, take) {
	const own = new Uint32Array(8);
	take(own);
	let sum = 0;
	for (let turn = 0; turn < 4; turn++) {
		try {
			sum += own[0] + own[1] + own[2];
			if (turn === 1) own[key] = 4;
			sum += own[0] + own[1] + own[2];
		} catch {
			sum += (own[0] === undefined ? 100 : own[0] * 10) + own[1] * 2 + own[2] * 3;
			own[1] = sum;
		}
	}
	return `${sum} ${own[0]} ${own[1]} ${own.length}`;
}

function loudLoop(turns, take, between) {
	const own = new Uint32Array(8);
	take(own);
	let sum = 0;
	for (let turn = 0; turn < turns; turn++) {
		sum += (own[0] ^ own[1]) + own[2] * own[3] + own[turn & 7];
		if (turn === 3) between(own);
		own[turn & 7] = sum;
	}
	return sum;
}

function quietLoop(turns, take, between) {
	const own = new Uint32Array(8);
	take(own);
	let last;
	for (let turn = 0; turn < turns; turn++)
		last = { turn, sum: (own[0] * 3) ^ (own[1] * 5) ^ (own[2] * 7) ^ own[3] ^ last?.sum };
	between(own);
	return `${last?.sum} ${own[1]} ${own[2]} ${own[3]}`;
}

function* madeForSteps(take) {
	const own = new Uint32Array(8);
	take(own);
	yield own[0] * own[1] + own[2] - ((own[3] ^ own[0]) + own[1] * 2);
	yield own[0] * own[1] + own[2] - ((own[3] ^ own[0]) + own[1] * 2);
}

const nothing = () => {};
const shrink = (array) => array.buffer.resize(4);
const grow = (array) => array.buffer.resize(array.buffer.maxByteLength);
const fail = () => {
	throw new RangeError("stopped");
};
const failDetached = (array) => {
	detach(array);
	throw new RangeError("stopped");
};

for (let turn = 0; turn < 3; turn++) {
	for (const kind of ["fixed", "resizable"]) {
		const actions = [
			["nothing", nothing],
			["detach", detach],
			["fail", fail],
			["failDetached", failDetached],
			...(kind === "resizable"
				? [
						["shrink", shrink],
						["grow", grow],
					]
				: []),
		];
		for (const [action, between] of actions) {
			const name = `${turn} ${kind} ${action}`;
			attempt(`${name} straight`, () => straight(make(kind, 8), between));
			attempt(`${name} insideLoop`, () => insideLoop(make(kind, 8), 9, between));
			attempt(`${name} insideLoop, no turns`, () =>
				insideLoop(make(kind, 8), 0, between),
			);
			attempt(`${name} caught`, () => caught(make(kind, 8), between));
			attempt(`${name} nested`, () =>
				nested(make(kind, 12), new Float64Array(4), 3, 4, between),
			);
			attempt(`${name} getter`, () => {
				const from = make(kind, 4);
				return throughGetter(from, {
					get value() {
						between(from);
						return 5;
					},
				});
			});
			attempt(`${name} element`, () => {
				const from = make(kind, 4);
				const others = Object.defineProperty([], 0, { get: () => void between(from) });
				return throughElement(from, others);
			});
			attempt(`${name} sum`, () => {
				const from = make(kind, 4);
				const left = {
					valueOf() {
						between(from);
						return 1;
					},
				};
				return throughSum(from, left, 2);
			});
			attempt(`${name} stores`, () => {
				const into = make(kind, 4);
				const value = {
					valueOf() {
						between(into);
						return 6;
					},
				};
				return storesObject(into, value);
			});
			attempt(`${name} generator`, () => {
				const from = make(kind, 4);
				const steps = stepped(from);
				const first = steps.next().value;
				try {
					between(from);
				} catch {}
				const second = steps.next(2).value;
				return `${first} ${second} ${steps.next().value}`;
			});
		}
	}
	for (const [action, between] of [
		["nothing", nothing],
		["detach", detach],
		["fail", fail],
		["failDetached", failDetached],
	]) {
		const name = `${turn} made ${action}`;
		let own;
		const take = (array) => {
			own = array;
			seeded(array);
		};
		const key = {
			toString() {
				between(own);
				return "5";
			},
		};
		attempt(`${name} handled`, () => handled(key, take));
		attempt(`${name} handledInLoop`, () => handledInLoop(key, take));
		attempt(`${name} loudLoop`, () => loudLoop(9, take, between));
		attempt(`${name} quietLoop`, () => quietLoop(9, take, between));
		attempt(`${name} quietLoop, no turns`, () => quietLoop(0, take, between));
		attempt(`${name} steps`, () => {
			const steps = madeForSteps(take);
			const first = steps.next().value;
			try {
				between(own);
			} catch {}
			return `${first} ${steps.next().value}`;
		});
	}
	const words = filled(16);
	const state = new Int32Array([1, -2]);
	log(`${turn} rounds`, rounds(state, words, 80));
	log(`${turn} rounds, no turns`, rounds(state, words, 0));
	log(`${turn} rounds, short`, rounds(state, filled(7), 40));
	log(`${turn} words`, [...words].join());
	for (const [first, count] of [
		[0, 4],
		[-2, 6],
		[2, 9],
		[0.5, 3],
		[2 ** 31 - 2, 4],
	])
		log(
			`${turn} past ${first} ${count}`,
			past(filled(4), new Uint8Array(6), first, count),
		);
	log(`${turn} either`, either(true, filled(4), undefined));
	log(`${turn} or other`, either(false, undefined, filled(4)));
	attempt(`${turn} neither`, () => either(true, undefined, filled(4)));
	// Nothing tells the module what the elements of a list are.
	const strangers = [
		null,
		undefined,
		"12345678",
		[1, 2, 3, 4, 5, 6, 7, 8],
		[1.5, , "3", 4],
		new Float32Array([1.5, 2, 3, 4, 5]),
		new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]),
		new BigInt64Array(8),
		new Uint32Array(0),
		filled(3),
		{ 0: 1, 1: 2, 2: 3, 3: 4, 4: 5 },
		new Proxy(filled(8), {}),
		Object.create(filled(8)),
	];
	strangers.forEach((stranger, at) => {
		const name = `${turn} stranger ${at}`;
		attempt(`${name} straight`, () => straight(stranger, nothing));
		attempt(`${name} insideLoop`, () => insideLoop(stranger, 5, nothing));
		attempt(`${name} throughSum`, () => throughSum(stranger, 1, "2"));
		attempt(`${name} caught`, () => caught(stranger, nothing));
		attempt(`${name} past`, () => past(stranger, new Uint8Array(6), 1, 4));
		attempt(`${name} past into`, () => past(filled(4), stranger, 1, 4));
		attempt(`${name} nested`, () => nested(stranger, new Float64Array(4), 2, 2, nothing));
		attempt(`${name} rounds`, () => rounds(stranger, filled(16), 20));
		attempt(`${name} rounds of`, () => rounds(new Int32Array(2), stranger, 20));
		attempt(`${name} stores`, () => storesObject(stranger, 5));
	});
}
console.log(lines.join("\n"));
