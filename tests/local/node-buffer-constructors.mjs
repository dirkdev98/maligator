import { Buffer } from "node:buffer";

function Instance() {}

const input = Buffer.from([17, 25]);
const cases = {
	from: ["hi"],
	copyBytesFrom: [Uint8Array.of(17, 25)],
	alloc: [3, 42],
	allocUnsafe: [3],
	allocUnsafeSlow: [3],
	isBuffer: [input],
	compare: [input, input],
	isEncoding: ["utf8"],
	concat: [[input, input]],
	byteLength: ["hi", "utf8"],
};

function attempt(run) {
	try {
		return run();
	} catch (error) {
		return [error.name];
	}
}

const observed = Object.entries(cases).map(([name, args]) => {
	const method = Buffer[name];
	const descriptor = Object.getOwnPropertyDescriptor(method, "prototype");
	let reads = 0;
	const target = new Proxy(Instance, {
		get(object, key) {
			if (key === "prototype") reads++;
			return Reflect.get(object, key);
		},
	});
	const result = attempt(() => {
		const value = Reflect.construct(method, args, target);
		if (Buffer.isBuffer(value)) {
			return name.startsWith("allocUnsafe") ? value.length : Array.from(value);
		}
		return Object.getPrototypeOf(value) === Instance.prototype;
	});
	return [name, descriptor?.value.constructor === method, reads, result];
});

const bound = Buffer.alloc.bind(undefined, 3, 42);
const targetThatThrows = new Proxy(Instance, {
	get(object, key) {
		if (key === "prototype") throw new RangeError("blocked prototype lookup");
		return Reflect.get(object, key);
	},
});
console.log(
	JSON.stringify({
		observed,
		direct: attempt(() => Array.from(new Buffer.alloc(3, 42))),
		primitiveResult: attempt(
			() =>
				Object.getPrototypeOf(new Buffer.isEncoding("utf8")) ===
				Buffer.isEncoding.prototype,
		),
		bound: attempt(() => Array.from(new bound())),
		nonConstructor: attempt(() => Reflect.construct(Buffer.of, [42])),
		prototypeError: attempt(() =>
			Reflect.construct(Buffer.alloc, ["wrong size"], targetThatThrows),
		),
	}),
);
