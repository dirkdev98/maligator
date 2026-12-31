// The upper half of a NaN can look like the class of any other value. Reads NaNs of every
// such half in each way that makes a value of raw bits.
const HIGHS = [];
for (const top of [0x7ff0, 0xfff0])
	for (let low = 0; low < 16; low++)
		for (const rest of [0, 1, 0xffff]) HIGHS.push((top + low) * 0x10000 + rest);
const LOWS = [1, 7, 0x80000000, 0xffffffff];

const words = new Uint32Array(2);
const doubles = new Float64Array(words.buffer);
const little = new DataView(words.buffer);
const big = new DataView(new ArrayBuffer(8));
const bytes = Buffer.alloc(8);
const half = new Uint16Array(1);
const halves = new Float16Array(half.buffer);
const single = new Uint32Array(1);
const singles = new Float32Array(single.buffer);
const singleBytes = Buffer.from(single.buffer);

const read = (array, index) => array[index];
const replace = (array, index, value) => {
	array[index] = value;
	return array[index];
};
const sum = (array) => {
	let total = 0;
	for (let index = 0; index < array.length; index++) total += array[index];
	return total;
};
const copy = (array) => {
	const out = [];
	for (let index = 0; index < array.length; index++) out.push(array[index]);
	return out;
};

const WAYS = {
	element: () => read(doubles, 0),
	at: () => doubles.at(0),
	"little-endian view": () => little.getFloat64(0, true),
	"big-endian view": () => big.getFloat64(0),
	"little-endian buffer": () => bytes.readDoubleLE(0),
	"big-endian buffer": () => Buffer.from(big.buffer).readDoubleBE(0),
	"stored in an array": () => replace([1, 2.5, 3], 1, doubles[0]),
	sum: () => sum(doubles),
	copied: () => copy(doubles)[0],
	spread: () => [...doubles][0],
	"Array.from": () => Array.from(doubles)[0],
	map: () => doubles.map((value) => value)[0],
	find: () => doubles.find(() => true),
	reduce: () => doubles.reduce((value) => value),
	toSorted: () => doubles.toSorted()[0],
	entries: () => [...doubles.entries()][0][1],
	"structured clone": () => structuredClone({ value: doubles[0] }).value,
	"cloned array": () => structuredClone(doubles)[0],
	negated: () => -doubles[0],
	product: () => doubles[0] * 2,
	"Math.max": () => Math.max(1, doubles[0]),
};
const NARROW_WAYS = {
	half: () => read(halves, 0),
	"half view": () => new DataView(half.buffer).getFloat16(0, true),
	single: () => read(singles, 0),
	"single view": () => new DataView(single.buffer).getFloat32(0, true),
	"little-endian single buffer": () => singleBytes.readFloatLE(0),
	"big-endian single buffer": () => Buffer.from(singleBytes).swap32().readFloatBE(0),
};

const describe = (value) =>
	[typeof value, value === value, Object.is(value, NaN), value | 0, `${value}`].join(" ");
const seen = new Map();
const note = (ways) => {
	for (const [name, way] of Object.entries(ways)) {
		const line = `${name}: ${describe(way())}`;
		seen.set(line, (seen.get(line) ?? 0) + 1);
	}
};
for (const high of HIGHS)
	for (const low of LOWS) {
		words.set([low, high]);
		big.setUint32(0, high);
		big.setUint32(4, low);
		bytes.writeUInt32LE(low, 0);
		bytes.writeUInt32LE(high, 4);
		note(WAYS);
	}
for (const sign of [0, 1])
	for (let payload = 1; payload < 0x400; payload += 31) {
		half[0] = sign * 0x8000 + 0x7c00 + payload;
		single[0] = sign * 0x80000000 + 0x7f800000 + payload * 0x2000;
		note(NARROW_WAYS);
	}
for (const [line, count] of seen) console.log(count, line);
