import { Buffer } from "node:buffer";

const numericKinds = [
	Int8Array,
	Uint8Array,
	Uint8ClampedArray,
	Int16Array,
	Uint16Array,
	Int32Array,
	Uint32Array,
	Float32Array,
	Float64Array,
];
if (typeof Float16Array === "function") numericKinds.push(Float16Array);

const edgeValues = [
	NaN,
	Infinity,
	-Infinity,
	-0,
	0,
	-0.5,
	0.5,
	1.5,
	2.5,
	253.5,
	254.5,
	255.5,
	-129,
	128,
	-1,
	256,
	-32769,
	32768,
	65536,
	-2147483649,
	2147483648,
	4294967296,
	4294967297,
	-4294967297,
	2 ** 63 + 2048,
	-(2 ** 63) - 2048,
	Number.MAX_VALUE,
	1 + 2 ** -11,
	1 + 3 * 2 ** -11,
	2 ** -25,
	3 * 2 ** -25,
	65519,
	65520,
	1 + 2 ** -24,
	1 + 3 * 2 ** -24,
];

function print(label, values) {
	const displayed = [];
	for (const value of values) {
		displayed.push(Object.is(value, -0) ? "-0" : String(value));
	}
	console.log(label, displayed.join(","));
}

switch (process.env.MAL_TA_CONVERSION_CASE) {
	case "numeric": {
		for (const Source of numericKinds) {
			const source = new Source(137);
			source.set(edgeValues);
			source[127] = 77;
			source[128] = -12;
			source[136] = 31;
			for (const Target of numericKinds) {
				if (Source === Target) continue;
				const target = new Target(source.length + 2);
				target[0] = 11;
				target[target.length - 1] = 22;
				target.set(source, 1);
				print(Source.name + "->" + Target.name, target);
			}
		}
		break;
	}
	case "bigint": {
		const signed = new BigInt64Array([-1n, -(1n << 63n), 9007199254740993n]);
		const unsigned = new BigUint64Array(signed.length);
		unsigned.set(signed);
		print("unsigned", unsigned);
		print("signed", new BigInt64Array(unsigned));
		break;
	}
	case "set-overlap": {
		const length = 137;
		const buffer = new ArrayBuffer(length * Float32Array.BYTES_PER_ELEMENT);
		const source = new Int16Array(buffer, 0, length);
		const target = new Float32Array(buffer, 0, length);
		for (let i = 0; i < length; i++) source[i] = i - 68;
		target.set(source);
		print("set", target);
		break;
	}
	case "slice-overlap": {
		const speciesBuffer = new ArrayBuffer(16);
		const speciesTarget = new Uint16Array(speciesBuffer, 0, 4);
		class Alias extends Uint8Array {
			static get [Symbol.species]() {
				return function () {
					return speciesTarget;
				};
			}
		}
		const alias = new Alias(speciesBuffer, 0, 4);
		alias.set([1, 2, 200, 4]);
		print("slice", alias.slice());
		break;
	}
	case "shared": {
		const buffer = new SharedArrayBuffer(16);
		const source = new Int16Array(buffer, 0, 4);
		const target = new Uint8ClampedArray(buffer, 2, 4);
		source.set([-1, 23, 300, 11]);
		target.set(source);
		print("same backing", target);
		const distinct = new Uint8ClampedArray(new SharedArrayBuffer(4));
		source.set([-1, 23, 300, 11]);
		distinct.set(source);
		print("distinct backings", distinct);
		break;
	}
	case "constructor": {
		const source = new Float64Array(edgeValues);
		print("constructor", new Int16Array(source));
		break;
	}
	case "species": {
		class Source extends Float64Array {
			static get [Symbol.species]() {
				return Uint8ClampedArray;
			}
		}
		const source = new Source(edgeValues);
		print("species", source.slice(3, -1));
		break;
	}
	case "buffer": {
		const source = new Float64Array(edgeValues);
		print("buffer", Buffer.from(source));
		break;
	}
	case "iterator": {
		const source = new Float64Array([250, 1.5, -12]);
		source[Symbol.iterator] = function* () {
			yield this[1];
			yield this[2];
			yield this[0];
		};
		print("iterator", Uint8ClampedArray.from(source));
		break;
	}
	case "of-numeric": {
		for (const Kind of numericKinds) print(Kind.name, Kind.of(...edgeValues));
		break;
	}
	case "of-coercion": {
		const backing = Uint8Array.of(7, 8, 9, 10, 11, 12);
		const view = backing.subarray(1, -1);
		const result = Uint8Array.of.call(
			function View() {
				return view;
			},
			257,
			{
				valueOf() {
					print("during coercion", backing);
					return 2;
				},
			},
			3,
		);
		print("result", result);
		print("backing", backing);
		break;
	}
	default:
		throw new Error("Expected a typed-array conversion case");
}
