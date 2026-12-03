let calls = 0;
let arity;
function fallback() {
	calls++;
	return 1;
}
function inspect(
	{ x = fallback(), ...props } = {},
	[head = fallback(), ...tail] = [],
	...rest
) {
	arity = arguments.length;
	return [x, props, head, tail, rest, arguments[2]];
}
function mapped(first) {
	first = 5;
	return [first, arguments[0], arguments[2], arguments.length];
}

function show(value) {
	return JSON.stringify(value, (_, item) =>
		typeof item === "symbol" || item === undefined ? String(item) : item,
	);
}
function run(label, ...args) {
	calls = 0;
	let result;
	try {
		result = show(inspect(...args));
	} catch (error) {
		result = error.name;
	}
	console.log(label, result, arity, calls);
}

run("number", 7);
run("string", "ab");
run("boxed string", Object.assign(new String("ab"), { x: 4, y: 5 }));
run("symbol", Symbol("s"));
run("null", null);
run("undefined", undefined);
run("none");
const reads = [];
run("getters", {
	get y() {
		reads.push("y");
		return 2;
	},
	get x() {
		reads.push("x");
		return 3;
	},
	z: 1,
});
console.log("getter order", reads.join(","));
const custom = [1, 2];
custom[Symbol.iterator] = function* () {
	yield 9;
	yield 8;
	yield 7;
};
run("custom iterator", {}, custom);
run("two", { x: 4 }, [6]);
run("extra", { x: 4, y: 5 }, [6], "third", "fourth");
console.log("mapped", show(mapped()), show(mapped(1, 2, 3)));

let total = 0;
for (const args of [[{ x: 1, y: 2 }, [3, 4], 5], []]) {
	for (let i = 0; i < 1000; i++) {
		const [x, props, head, tail, rest, third] = inspect(...args, 7);
		total += x + (props.y ?? 0) + head + tail.length + rest.length + (third ?? 0);
	}
}
console.log("transition", total, arity);

let receiver;
Object.defineProperty(Object.prototype, "2", {
	configurable: true,
	get() {
		receiver = this;
		return "inherited";
	},
});
run("inherited index", 7);
console.log(
	"receiver",
	Object.prototype.toString.call(receiver),
	receiver.length,
	receiver[0],
);
delete Object.prototype[2];
