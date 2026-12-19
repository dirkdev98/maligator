/**
 * Packed typed-array reads through locals, object fields and parameters (B6: field
 * and parameter reads within 20% of local reads). Every kernel sums the same three
 * columns, shaped like the compiler's packed IR (`Uint8Array` opcodes and two
 * `Int32Array` operand columns), so the kernels differ only in how they reach the
 * arrays:
 *
 * - local: the kernel allocates and fills the arrays itself, so their type is evident
 *   in the function that reads them.
 * - field: every read goes through a property of a plain object, as the verifier and
 *   code generator read `ir.op[index]`.
 * - hoisted: the fields are read once into locals before the loop.
 * - parameter: the arrays arrive as arguments.
 *
 * The same file runs on Node and as a native executable built by the legacy
 * compiler; the checksum must match across kernels and hosts. Kernels run in a
 * rotating order each round. Prints one JSON line.
 *
 *   node bench/poc/native-host/typed-array.ts [elements] [passes] [rounds]
 */

interface Columns {
	readonly op: Uint8Array;
	readonly a: Int32Array;
	readonly b: Int32Array;
}

const SEED = 0x2545f491;

function columns(length: number): Columns {
	const op = new Uint8Array(length);
	const a = new Int32Array(length);
	const b = new Int32Array(length);
	let state = SEED;
	for (let index = 0; index < length; index++) {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		op[index] = state & 31;
		a[index] = state >> 3;
		b[index] = state & 0xffff;
	}
	return { op, a, b };
}

function local(length: number, passes: number): Array<number> {
	const op = new Uint8Array(length);
	const a = new Int32Array(length);
	const b = new Int32Array(length);
	let state = SEED;
	for (let index = 0; index < length; index++) {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		op[index] = state & 31;
		a[index] = state >> 3;
		b[index] = state & 0xffff;
	}
	const start = performance.now();
	let sum = 0;
	for (let pass = 0; pass < passes; pass++)
		for (let index = 0; index < length; index++)
			sum = (sum + op[index]! + a[index]! + b[index]!) | 0;
	return [sum, performance.now() - start];
}

function field(ir: Columns, length: number, passes: number): Array<number> {
	const start = performance.now();
	let sum = 0;
	for (let pass = 0; pass < passes; pass++)
		for (let index = 0; index < length; index++)
			sum = (sum + ir.op[index]! + ir.a[index]! + ir.b[index]!) | 0;
	return [sum, performance.now() - start];
}

function hoisted(ir: Columns, length: number, passes: number): Array<number> {
	const start = performance.now();
	const op = ir.op;
	const a = ir.a;
	const b = ir.b;
	let sum = 0;
	for (let pass = 0; pass < passes; pass++)
		for (let index = 0; index < length; index++)
			sum = (sum + op[index]! + a[index]! + b[index]!) | 0;
	return [sum, performance.now() - start];
}

function parameter(
	op: Uint8Array,
	a: Int32Array,
	b: Int32Array,
	length: number,
	passes: number,
): Array<number> {
	const start = performance.now();
	let sum = 0;
	for (let pass = 0; pass < passes; pass++)
		for (let index = 0; index < length; index++)
			sum = (sum + op[index]! + a[index]! + b[index]!) | 0;
	return [sum, performance.now() - start];
}

const length = Number(process.argv[2] ?? "1200000");
const passes = Number(process.argv[3] ?? "10");
const rounds = Number(process.argv[4] ?? "7");
const ir = columns(length);
const kernels = ["local", "field", "hoisted", "parameter"];
const times: Record<string, Array<number>> = {};
for (const kernel of kernels) times[kernel] = [];
let checksum: number | undefined;
for (let round = 0; round < rounds; round++) {
	for (let step = 0; step < kernels.length; step++) {
		const kernel = kernels[(round + step) % kernels.length]!;
		const [sum, ms] =
			kernel === "local"
				? local(length, passes)
				: kernel === "field"
					? field(ir, length, passes)
					: kernel === "hoisted"
						? hoisted(ir, length, passes)
						: parameter(ir.op, ir.a, ir.b, length, passes);
		if (checksum === undefined) checksum = sum;
		else if (sum !== checksum)
			throw new Error(`${kernel} summed ${sum}, other kernels ${checksum}`);
		times[kernel]!.push(ms!);
	}
}
console.log(JSON.stringify({ checksum, elements: length, passes, rounds, times }));
