const log = [];
class Base {
	set level(value) {
		log.push("base:" + value);
		this.stored = value;
	}
}
class Sink extends Base {
	stored = 0;
	set index(value) {
		log.push("index:" + value);
		this.latest = value * 2;
	}
	get index() {
		return this.latest;
	}
	reset(value) {
		this.index = value;
		return this.latest;
	}
}
const sink = new Sink();
function writeSink(value) {
	const assigned = (sink.index = value);
	return assigned === value ? sink.latest : "wrong assignment value";
}
function writeInherited(value) {
	sink.level = value;
	return sink.stored;
}
function writeThis(value) {
	return sink.reset(value);
}
function sample(label, value) {
	let result;
	try {
		result = [writeSink(value), writeInherited(value), writeThis(value + 1)].join(",");
	} catch (error) {
		result = error.constructor.name;
	}
	console.log(label, result, log.splice(0).join(" "));
}
sample("class", 1);
Object.defineProperty(sink, "index", { value: 5, writable: true, configurable: true });
sample("own data", 2);
delete sink.index;
sample("restored", 3);
const original = Object.getOwnPropertyDescriptor(Sink.prototype, "index");
Object.defineProperty(Sink.prototype, "index", {
	configurable: true,
	set(value) {
		log.push("replaced:" + value);
		this.latest = -value;
	},
});
sample("replaced", 4);
Object.defineProperty(Sink.prototype, "index", {
	configurable: true,
	get: original.get,
	set: undefined,
});
sample("getter only", 5);
Object.defineProperty(Sink.prototype, "index", original);
Object.defineProperty(Sink.prototype, "index", {
	configurable: true,
	set() {
		throw new RangeError("setter failed");
	},
});
sample("throwing", 6);
Object.defineProperty(Sink.prototype, "index", original);
class Other {
	set index(value) {
		log.push("other:" + value);
		this.latest = value + 100;
	}
	set level(value) {
		log.push("other level:" + value);
		this.stored = -value;
	}
	reset(value) {
		this.index = value;
		return this.latest;
	}
}
Object.setPrototypeOf(sink, Other.prototype);
sample("other prototype", 7);
Object.setPrototypeOf(sink, Sink.prototype);
Object.preventExtensions(sink);
sample("restored again", 8);
