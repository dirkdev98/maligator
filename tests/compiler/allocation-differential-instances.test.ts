import { describe, test } from "vitest";
import { buildsNative } from "../poc/support.ts";
import { agreeWithNode, setupAllocationTests } from "./allocation-testing.ts";

setupAllocationTests();

/** `write` goes around with a writer of its own, whose methods are copied into the loop. */
const PRELUDE = `
const turns = +process.argv[2];
const log = [];
const note = (...values) => { log.push(values.join(":")); return values.at(-1); };
const attempt = (name, run) => {
	let answer;
	try { answer = run(); } catch (error) { answer = error.name; }
	console.log(name, answer, log.splice(0).join());
};
class Writer {
	constructor(limit) { this.pos = 0; this.out = ""; this.limit = limit; }
	write(unit) { this.out += unit; this.pos++; if (this.pos === this.limit) { this.out += "|"; this.pos = 0; } }
}
function write(between, list = []) {
	const writer = new Writer(4);
	for (let i = 0; i < turns; i++) {
		writer.write(i % 10);
		if (list[i]) between(i);
		writer.write("-");
	}
	return [writer.out, writer.pos, writer.limit].join();
}
const ordinary = Object.getOwnPropertyDescriptor(Writer.prototype, "write");
const restore = () => Object.defineProperty(Writer.prototype, "write", ordinary);
const at = (...turns) => turns.reduce((list, turn) => ((list[turn] = true), list), []);`;

const INPUTS = [["9"], ["0"], ["30"]];

describe.skipIf(!buildsNative)("a loop that works on an instance of its function", () => {
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };

	test.each<[name: string, source: string]>([
		[
			"runs the method that its class has by then",
			`
attempt("first", () => write(note));
attempt("replaced", () => write((i) => { Reflect.set(Writer.prototype, "write", function (unit) { note(unit, this.pos, this.out); this.pos += 10; }); }, at(3)));
restore();
attempt("and back", () => write((i) => { if (i === 2) Reflect.set(Writer.prototype, "write", function () { note(this.pos); this.pos = i; }); else restore(); }, at(2, 5)));
attempt("getter", () => write(() => { Object.defineProperty(Writer.prototype, "write", { configurable: true, get() { note("get", this.pos, this.out); return ordinary.value; } }); }, at(1)));
restore();
attempt("gone", () => write(() => { delete Writer.prototype.write; }, at(4)));
restore();
attempt("parent", () => write(() => { delete Writer.prototype.write; Object.setPrototypeOf(Writer.prototype, { write(unit) { note("parent", unit); } }); }, at(0)));
restore();
attempt("last", () => write(note));`,
		],
		[
			"finds a method again after a run of itself changed it",
			`
let depth = 0;
const nested = (i) => {
	if (depth > 1) return;
	depth++;
	Reflect.set(Writer.prototype, "write", function (unit) { this.out += "<" + unit + ">"; });
	note(write(nested, at(1)));
	restore();
	note(write(nested, at(1)));
	depth--;
};
attempt("nested", () => write(nested, at(0, 2, 6)));
attempt("after", () => write(note, at(1)));`,
		],
		[
			"gives the fields back to an object that something else gets",
			`
function shared(at, change) {
	const writer = new Writer(3);
	let seen;
	for (let i = 0; i < turns; i++) {
		writer.write(i % 10);
		if (i === at) { seen = writer; change(writer); }
		if (seen) note(seen.pos, seen.out);
	}
	return [writer.out, writer.pos, seen === writer, Object.keys(writer)].join();
}
for (const change of [
	() => {},
	(writer) => { writer.pos = 2; },
	(writer) => { delete writer.pos; },
	(writer) => { Object.freeze(writer); },
	(writer) => { Object.defineProperty(writer, "pos", { get: () => note("read", 1), set: (value) => note("set", value) }); },
	(writer) => { Reflect.set(writer, "write", (unit) => note("own", unit)); },
])
	for (const at of [0, 5, 50]) attempt("shared", () => shared(at, change));`,
		],
		[
			"runs the setter that a field of a new object finds",
			`
attempt("first", () => write(note));
let kept;
Object.defineProperty(Writer.prototype, "pos", { configurable: true, get() { return 3; }, set(value) { note("set", value); kept = this; } });
attempt("setter", () => write((i) => { note(kept.out); kept.out = "o" + i; }, at(1, 4)));
delete Writer.prototype.pos;
Object.defineProperty(Writer.prototype, "out", { configurable: true, value: "fixed", writable: false });
attempt("locked", () => write(note));
delete Writer.prototype.out;
attempt("last", () => write(note));`,
		],
		[
			"leaves with the error of what its methods run",
			`
const unit = (at, error) => ({ toString() { if (--at < 0) throw error; return "u"; } });
function each(value) {
	const writer = new Writer(2);
	for (let i = 0; i < turns; i++) { writer.write(value); note(writer.pos); }
	return writer.out;
}
attempt("whole", () => each("v"));
attempt("error", () => each(unit(4, new RangeError("unit"))));
attempt("between", () => write(() => { throw new Error("between"); }, at(2)));
attempt("symbol", () => each(Symbol("s")));`,
		],
	])("%s", async (_, source) => {
		await agreeWithNode(PRELUDE + source, [undefined, stress], INPUTS);
	});

	test("does so for functions without strict mode as well", async () => {
		await agreeWithNode(
			{
				"main.js": 'import "./script.cjs";',
				"script.cjs": `
const turns = +process.argv[2];
function Base() {}
Base.prototype.add = function (value) { this.sum += value; this.count++; return this; };
function Counter(given) { this.sum = given; this.count = 0; if (given === 3) return { sum: 1, count: 2, add(value) { this.sum -= value; } }; }
Counter.prototype = Object.create(Base.prototype);
function count(given, change) {
	const counter = new Counter(given);
	for (let i = 0; i < turns; i++) { counter.add(i / 2); if (i === 4) change(); }
	return counter.sum + ":" + counter.count;
}
const { add } = Base.prototype;
const lines = [];
for (const given of [0, 3, "s", 1]) {
	lines.push(count(given, () => {}), count(given, () => { Reflect.set(Base.prototype, "add", function () { this.count--; }); }));
	lines.push(count(given, () => { Reflect.set(Base.prototype, "add", add); }));
	lines.push(count(given, () => { Object.defineProperty(Base.prototype, "count", { value: 7, configurable: true }); }), count(given, () => { delete Base.prototype.count; }));
}
console.log(lines.join(" "));`,
			},
			[undefined, stress],
			INPUTS,
		);
	});
});
