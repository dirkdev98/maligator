const seen = [];

function create(label) {
	return {
		label,
		read(unused, first, last) {
			seen.push(label, this.label);
			return [this.label, label, first?.value, last?.value, seen.length];
		},
	};
}

function call(object, first, last) {
	return object.read("ignored", first, last, "extra");
}

function counted(first) {
	return [first, arguments.length, arguments[3]];
}

function defaulted(first = (seen.push("default"), "absent")) {
	return [first, seen.length, seen.at(-1)];
}

const first = create("first");
const second = create("second");
const kept = first.read;
let calls = 0;
const fallback = Object.freeze({
	get read() {
		seen.push("getter");
		calls++;
		return counted;
	},
});
const proxy = new Proxy(second, {
	get(target, key, receiver) {
		seen.push(String(key));
		return Reflect.get(target, key, receiver);
	},
});
const reentry = {
	get value() {
		return second.read(undefined, { value: "inner" }, { value: "end" })[2];
	},
};

console.log(
	JSON.stringify([
		first.read("ignored", { value: "first" }),
		Reflect.apply(kept, second, ["ignored", { value: "borrowed" }]),
		call(first, reentry, { value: "outer" }),
		call(proxy, { value: "proxied" }),
		call(fallback, { value: "miss" }),
		defaulted(),
		defaulted("given", "extra"),
		calls,
		seen,
	]),
);

Object.defineProperty(first, "read", {
	get() {
		throw new Error("read before the call");
	},
});
try {
	call(first, null, null);
} catch (error) {
	console.log(error.message);
}
