// Run compiled with MAL_HOST_GC=1. A suspended activation keeps its receiver only when
// code after a resume can read `this`; the interpreter keeps every frame's receiver.
const gc = globalThis.__mal_collect_garbage;
if (typeof gc !== "function") throw new Error("MAL_HOST_GC=1 is required");

class Base {
	describe() {
		return "super";
	}
}
class Derived extends Base {
	async viaSuper(gate) {
		await gate;
		return super.describe();
	}
}
async function ignoresThis(gate) {
	await gate;
	return "ignored";
}
async function readsThisBeforeAwait(gate) {
	const label = this.label;
	await gate;
	return label;
}
async function readsThis(gate) {
	await gate;
	return this.label;
}
async function readsThisInArrow(gate) {
	await gate;
	return (() => this.label)();
}
async function readsThisInEval(gate) {
	await gate;
	return eval("this.label");
}
async function readsThisInCatch(gate) {
	try {
		await gate;
		return "resolved";
	} catch {
		return this.label;
	}
}
function* generatorIgnoresThis() {
	yield 0;
	return "ignored";
}
function* generatorReadsThis() {
	yield 0;
	return this.label;
}

const scenarios = [
	["ignores this", ignoresThis],
	["reads this before await", readsThisBeforeAwait],
	["reads this", readsThis],
	["reads this in arrow", readsThisInArrow],
	["reads this in eval", readsThisInEval],
	["reads this in catch", readsThisInCatch, "reject"],
	["reads this through super", Derived.prototype.viaSuper, "resolve", Derived.prototype],
	["generator ignores this", generatorIgnoresThis, "generator"],
	["generator reads this", generatorReadsThis, "generator"],
];

function start(method, mode, prototype) {
	const receiver = Object.create(prototype ?? Object.prototype);
	receiver.label = "label";
	receiver.payload = new Uint8Array(1 << 16);
	globalThis.reference = new WeakRef(receiver);
	if (mode === "generator") {
		const iterator = method.call(receiver);
		iterator.next();
		return () => iterator.next().value;
	}
	let settle;
	const gate = new Promise((resolve, reject) => {
		settle = mode === "reject" ? reject : resolve;
	});
	const pending = method.call(receiver, gate);
	return () => {
		settle(new Error("gate"));
		return pending;
	};
}

function run(index) {
	if (index === scenarios.length) return;
	const [name, method, mode, prototype] = scenarios[index];
	const resume = start(method, mode, prototype);
	// A later task clears WeakRef's kept objects before the forced collection.
	setTimeout(async () => {
		gc();
		const state = globalThis.reference.deref() === undefined ? "released" : "retained";
		console.log(`${name}: ${state} ${await resume()}`);
		run(index + 1);
	}, 0);
}
run(0);
