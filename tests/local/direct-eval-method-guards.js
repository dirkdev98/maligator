// Direct eval can assign any binding it sees, so calls specialized from a binding's single
// source assignment must stay guarded. Every line must match Node.

function Counter(start) {
	this.value = start;
}
Counter.prototype.step = function () {
	this.value += 1;
	return this.value;
};
function Doubler(start) {
	this.value = start;
}
Doubler.prototype.step = function () {
	this.value += 2;
	return this.value;
};

function runSteps(counter, count) {
	let total = 0;
	for (let i = 0; i < count; i++) total += counter.step();
	return total;
}

function evaluate(source) {
	return eval(source);
}

const hotCalls = 20000;
if (process.env.DIRECT_EVAL_CASE === "unrelated") {
	const calls = Number(process.env.DIRECT_EVAL_CALLS ?? hotCalls);
	// The compiler knows this receiver's constructor, so only the eval could hide its method.
	const counter = new Counter(0);
	let total = 0;
	for (let i = 0; i < calls; i++) total += counter.step();
	console.log("unrelated", calls, total, evaluate("6 * 7"));
	process.exit(0);
}

console.log("before", runSteps(new Counter(0), hotCalls));
evaluate("Counter.prototype.step = function () { this.value -= 1; return this.value; }");
console.log("replaced method", runSteps(new Counter(0), hotCalls));
evaluate("Counter = Doubler");
const rebound = new Counter(5);
console.log(
	"rebound constructor",
	runSteps(rebound, hotCalls),
	rebound instanceof Doubler,
	Counter.name,
);

function localScope() {
	function Local(x) {
		this.x = x;
	}
	Local.prototype.read = function () {
		return this.x;
	};
	const readAll = (count) => {
		let total = 0;
		for (let i = 0; i < count; i++) total += new Local(i).read();
		return total;
	};
	const before = readAll(hotCalls);
	eval(
		"Local = function (x) { this.x = -x; }; Local.prototype.read = function () { return this.x * 3; };",
	);
	return [before, readAll(hotCalls), Local.name];
}
console.log("local", localScope().join(" "));
