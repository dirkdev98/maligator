// Loops that read a field of an object from before the loop on every turn, with anything in its
// place that a program may have there, and with code that runs in the middle of such a loop.

const log = [];

class Encoder {
	constructor(table, limit) {
		this.table = table;
		this.limit = limit;
	}
	encode(text) {
		const out = new Uint8Array(text.length);
		for (let at = 0; at < text.length; at++) out[at] = this.table[text.charCodeAt(at)];
		return out;
	}
	sum(from) {
		let sum = 0;
		for (let at = from; at < this.limit; at++) sum += this.table[at];
		return sum;
	}
}

const table = (length, of = Uint8Array) =>
	of.from({ length }, (_, at) => (at * 7 + 3) & 0xff);
const wide = "caf\u00e9 \u20ac 12 \u0436 na\u00efve ";
for (const text of ["", "plain text", wide, wide.repeat(9).slice(4)])
	for (const given of [
		table(0x500),
		table(64),
		table(0x500, Uint16Array),
		table(300, Array),
		{ 32: 7 },
	])
		log.push([...new Encoder(given, 0).encode(text)].join());
for (const limit of [5, 5.5, -1, "4", undefined, null, 40, { valueOf: () => 3 }])
	log.push(
		[table(32), table(32, Array), table(20, Float64Array)]
			.map((given) => new Encoder(given, limit).sum(1))
			.join(),
	);

// The field is somewhere else, or no field at all.
function total(holder, turns) {
	let sum = 0;
	for (let at = 0; at < turns; at++) sum += holder.values[at] ?? 1000;
	return sum;
}
let reads = 0;
const values = table(6);
const holders = [
	{ values },
	{ first: 1, values },
	{
		get values() {
			reads++;
			return values;
		},
	},
	new Proxy({ values }, { get: (target, name) => (reads++, target[name]) }),
	Object.create({ values }),
	Object.freeze({ values: Array.from(values) }),
	{ values: "text" },
	{ values: 12 },
	Object.assign([], { values }),
	Object.assign(() => 1, { values }),
];
for (let round = 0; round < 3; round++)
	for (const [at, holder] of holders.entries())
		for (const turns of [0, 1, 6, 8]) {
			reads = 0;
			log.push(`${at}:${total(holder, turns)}/${reads}`);
		}
for (const none of [undefined, null, {}, 5]) {
	for (const turns of [0, 2])
		try {
			log.push(total(none, turns));
		} catch (error) {
			log.push(error.constructor.name);
		}
}

// What the loop converts replaces the field, so the next turn has to see the new one.
function mixed(state, items) {
	let sum = 0;
	for (let at = 0; at < items.length; at++) sum += state.factors[at] * items[at];
	return sum;
}
const state = { factors: table(8) };
const items = [1, 2, 3, 4, 5, 6, 7, 8];
log.push(mixed(state, items), mixed(state, items));
items[2] = {
	valueOf() {
		state.factors = table(8).map((value) => value * 2);
		return 3;
	},
};
log.push(mixed(state, items), mixed(state, items));
items[2] = 3;
items[5] = {
	valueOf() {
		Object.defineProperty(state, "factors", {
			get: () => (reads++, [9, 9, 9, 9, 9, 9, 9, 9]),
		});
		return 6;
	},
};
reads = 0;
log.push(mixed(state, items), reads, mixed(state, items), reads);

// The limit changes in the middle.
function bounded(state, items) {
	let seen = "";
	for (let at = 0; at < state.count; at++) seen += -items[at];
	return seen;
}
const counted = { count: 4 };
log.push(bounded(counted, [1, 2, 3, 4, 5, 6]), bounded(counted, [1, 2, 3, 4, 5, 6]));
const grows = { valueOf: () => (counted.count++, 7) };
log.push(bounded(counted, [1, grows, 3, 4, grows, 6, 7, 8]), counted.count);

// A store to the name through another object of the loop.
function drain(queue, other) {
	let sum = 0;
	for (let at = 0; at < 4; at++) {
		sum += queue.items[at];
		other.items = [at, 10, 20, 30];
	}
	return sum;
}
const queue = { items: [1, 2, 3, 4] };
log.push(drain(queue, { items: 0 }), drain(queue, { items: 0 }), drain(queue, queue));

// A chain of fields, whose last one the code after the loop reads.
function chained(parser, from) {
	let at = from;
	while (at < parser.state.end && parser.state.text.charCodeAt(at) !== 44) at++;
	return `${at} ${parser.state.text.length}`;
}
const parser = (text) => ({ state: { text, end: text.length } });
for (const text of ["one,two", "none", "\u0436\u0436\u0436,", ""])
	log.push(
		chained(parser(text), 0),
		chained(parser(text), 2),
		chained(parser(`${text}${wide}`), 1),
	);

// Shapes that a site meets one after the other.
for (let turn = 0; turn < 30; turn++) {
	const holder = turn % 3 === 0 ? { extra: turn, values } : { values };
	if (turn % 10 === 9) holder[`own${turn}`] = turn;
	log.push(total(holder, 6));
}
function* lazily(holder) {
	for (let at = 0; at < 3; at++) yield holder.values[at];
	let sum = 0;
	for (let at = 0; at < 6; at++) sum += holder.values[at];
	yield sum;
}
log.push(...lazily({ values }), ...lazily(holders[2]));

// A string that is something else after a conversion in the loop.
function weighted(holder, factors, at) {
	let sum = 0;
	for (let turn = 0; turn < factors.length; turn++)
		sum += holder.text.charCodeAt(at) * factors[turn];
	return sum;
}
function joined(holder, factors) {
	const codes = [];
	for (let turn = 0; turn < factors.length; turn++)
		codes.push(holder.text.charCodeAt(turn) + factors[turn]);
	return codes.join();
}
function nested(holder, factors, ends) {
	let sum = 0;
	for (let at = 0; at < ends; at++)
		for (let turn = 0; turn < factors.length; turn++)
			sum += holder.text.charCodeAt(at) * factors[turn];
	return sum;
}
const replacements = [
	"bcd",
	"",
	wide,
	5,
	null,
	undefined,
	{ charCodeAt: () => 1000 },
	{ charCodeAt: () => "text" },
	{ charCodeAt: (at) => ({ valueOf: () => at }) },
	{ charCodeAt: () => 3n },
	{ charCodeAt: 4 },
	["a"],
	new String("xyz"),
];
for (const text of replacements)
	for (const run of [weighted, joined, nested])
		for (const at of [0, 1, 50]) {
			const holder = { text: "abcdefgh" };
			log.push(run(holder, [1, 2, 3, 4], at));
			const factors = [1, { valueOf: () => ((holder.text = text), 2) }, 3, 4];
			try {
				log.push(run(holder, factors, at));
			} catch (error) {
				log.push(`${error.name}: ${error.message}`);
			}
		}

// Objects of one literal, whose fields the compiler knows the places of, and factors that are
// an integer in one call and something else in the next or halfway.
const scaled = (scale, offset, bias) => ({ scale, offset, bias });
function scale(settings, values) {
	let sum = 0;
	for (let at = 0; at < values.length; at++)
		sum += settings.scale * values[at] + settings.offset - settings.bias;
	return sum;
}
const weights = [2, 0.25, -0, NaN, 2 ** 31, "3", null, undefined, { valueOf: () => 7 }];
for (const weight of weights)
	for (const at of [0, 1, 2]) {
		const fields = [3, 4, 5];
		fields[at] = weight;
		log.push(scale(scaled(3, 4, 5), [1, 2, 3]), scale(scaled(...fields), [1, 2, 3]));
		const settings = scaled(3, 4, 5);
		const changes = {
			valueOf() {
				settings[["scale", "offset", "bias"][at]] = weight;
				return 2;
			},
		};
		log.push(scale(settings, [1, changes, 3, 4]), scale(settings, [1, 2, 3, 4]));
		delete settings.offset;
		log.push(scale(settings, [1, 2]));
		Object.defineProperty(settings, "bias", { get: () => at });
		log.push(scale(settings, [1, 2]));
	}

console.log(log.join("\n"));
