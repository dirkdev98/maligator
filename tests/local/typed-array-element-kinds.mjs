const out = [];
const log = (...x) =>
	out.push(
		x
			.map((v) => (Object.is(v, -0) ? "-0" : typeof v === "bigint" ? v + "n" : String(v)))
			.join(" "),
	);
const read = (v, i) => v[i];
const sum = (v, n) => {
	let s = 0;
	for (let i = 0; i < n; i++) s += v[i];
	return s;
};
const write = (v, i, x) => {
	v[i] = x;
	return v[i];
};
const kinds = [
	Uint8Array,
	Int8Array,
	Uint8ClampedArray,
	Uint16Array,
	Int16Array,
	Uint32Array,
	Int32Array,
	Float32Array,
	Float64Array,
];
if (typeof Float16Array !== "undefined") kinds.push(Float16Array);
for (let r = 0; r < 200; r++)
	for (const K of kinds) {
		const v = new K([0, 1, 2, 3]);
		read(v, 1);
		sum(v, 4);
		write(v, 0, 1);
	}
const vals = [
	-1,
	255,
	256,
	65535.5,
	2147483648,
	4294967295,
	-0,
	NaN,
	Infinity,
	1.5,
	0.1,
	300,
	-129,
];
for (const K of kinds) {
	const v = new K(3);
	log(
		K.name,
		...vals.map((x) => write(v, 1, x)),
		read(v, 3),
		read(v, -1),
		read(v, 1.5),
		sum(v, 3),
	);
}
for (const K of [BigInt64Array, BigUint64Array]) {
	const v = new K(2);
	log(K.name, write(v, 0, -1n), read(v, 0), read(v, 5));
	try {
		write(v, 0, 1);
	} catch (e) {
		log(e.constructor.name);
	}
}
for (const K of [...kinds, BigInt64Array]) {
	const off = new K(new ArrayBuffer(32), 8, 2);
	write(off, 1, K === BigInt64Array ? 7n : 7);
	log("off", read(off, 1), read(off, 2), new K(off.buffer)[8 / K.BYTES_PER_ELEMENT + 1]);
	const d = new K(4);
	write(d, 1, K === BigInt64Array ? 3n : 3);
	const before = read(d, 1);
	structuredClone(d.buffer, { transfer: [d.buffer] });
	log(
		"detached",
		before,
		read(d, 1),
		write(d, 1, K === BigInt64Array ? 3n : 3),
		d.length,
	);
	const rb = new ArrayBuffer(16, { maxByteLength: 64 });
	const track = new K(rb),
		fixed = new K(rb, 8, 1);
	write(track, 0, K === BigInt64Array ? 9n : 9);
	write(fixed, 0, K === BigInt64Array ? 5n : 5);
	const last = track.length;
	log("rsz", read(track, 0), read(fixed, 0), read(track, last));
	rb.resize(32);
	log(read(track, last), track.length);
	rb.resize(8);
	log(
		read(fixed, 0),
		read(track, 0),
		track.length,
		write(fixed, 0, K === BigInt64Array ? 5n : 5),
	);
	rb.resize(0);
	log(read(track, 0));
	rb.resize(16);
	log(read(fixed, 0), read(track, 0));
	const sh = new K(new SharedArrayBuffer(16));
	log("shared", write(sh, 1, K === BigInt64Array ? 4n : 4), read(sh, 1), read(sh, 100));
}
const mid = new Float64Array([1, 2, 3, 4]);
let c = 0;
const cut = (v, f) => {
	let s = 0;
	for (let i = 0; i < 4; i++) {
		s += v[i] ?? 100;
		if (i === 1) f();
	}
	return s;
};
log(
	"mid",
	cut(mid, () => structuredClone(mid.buffer, { transfer: [mid.buffer] })),
);
const rb2 = new ArrayBuffer(32, { maxByteLength: 32 }),
	m2 = new Float64Array(rb2);
m2.fill(2);
log(
	"mid",
	cut(m2, () => rb2.resize(16)),
);
class Sub extends Uint8Array {
	get extra() {
		return this[0];
	}
}
const sb = new Sub([4, 5]);
log(sb.extra, read(sb, 1), sb.length);
const u = new Uint32Array([0xffffffff, 0x80000000, 0x7fffffff]);
log(read(u, 0), read(u, 1), read(u, 2), read(u, 0) >>> 0, read(u, 0) | 0, sum(u, 3));
let hash = 7;
const pool = kinds.map((K) => {
	const v = new K(64);
	for (let i = 0; i < 64; i++) v[i] = i * 37 - 500;
	return v;
});
for (let i = 0; i < 20000; i++)
	hash = (Math.imul(hash, 31) + (read(pool[i % pool.length], i % 70) ?? 3) * 8) | 0;
log(hash);
console.log(out.join("\n"));
