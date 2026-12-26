// Prints one JSON line per case: its name and its result or the name of the error it throws.
function observe(name, run) {
	let result;
	try {
		result = run();
	} catch (error) {
		result = error.name;
	}
	console.log(JSON.stringify([name, result ?? null]));
}

class Seen {
	#field = 1;
	#method(value) {
		return [this.#field, value];
	}
	get #accessor() {
		return this.#field;
	}
	set #accessor(value) {
		this.#field = value;
	}
	get #onlyRead() {
		return "read";
	}
	static #shared() {
		return "shared";
	}
	run(code) {
		return eval(code);
	}
	arrow(code) {
		return (() => eval(code))();
	}
	static run(code, object) {
		return eval(code);
	}
}
const seen = new Seen();
for (const code of [
	"this.#method(2)",
	"this.#accessor",
	"this.#accessor = 5; this.#accessor",
	"this.#accessor += 2",
	"this.#onlyRead",
	"this.#onlyRead = 1",
	"this.#method = 1",
	"#method in this",
	"#accessor in {}",
	"({}).#method(1)",
	"Seen.#shared()",
	"this.#shared()",
	"this.#method.name",
	"this.#method.call({}, 1)",
	"(() => this.#method(3))()",
	"eval('this.#method(4)')",
	"new (class { #method() { return 'inner' } read() { return [this.#method(), eval('this.#method()')] } })().read()",
	"class Inner { read(outer) { return [outer.#method(6), eval('outer.#accessor')] } } new Inner().read(this)",
	"this.#missing",
]) {
	observe(code, () => seen.run(code));
	observe(`${code} in an arrow`, () => seen.arrow(code));
}
observe("a static eval", () => Seen.run("object.#method(this.#shared())", seen));

observe("an eval in a computed key", () => {
	const calls = [];
	class Keyed {
		[(calls.push(eval("(object) => object.#late()")), "key")]() {}
		#late() {
			return "late";
		}
	}
	return calls[0](new Keyed());
});
observe("a method that an eval hands out", () => {
	class Handed {
		#other() {
			return "other";
		}
		#method() {
			return this.#other();
		}
		take() {
			return eval("this.#method");
		}
		run() {
			return this.#method();
		}
	}
	const handed = new Handed();
	const direct = handed.run();
	const method = handed.take();
	const extracted = method.call(handed);
	let wrongReceiver;
	try {
		method.call({});
	} catch (error) {
		wrongReceiver = error.name;
	}
	return [direct, extracted, wrongReceiver];
});
