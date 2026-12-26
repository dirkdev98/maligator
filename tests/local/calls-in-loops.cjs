// `arguments` of sloppy functions, which share their values with the parameters, in calls
// that a loop repeats.
const log = [];
const out = (name, ...values) => log.push(`${name}: ${JSON.stringify(values)}`);

function aliased(value, other) {
	value = 5;
	arguments[1] = 7;
	return [arguments[0], other, arguments.length];
}
function reads(value) {
	return arguments.length > 1 ? value + arguments[1] : value;
}
function assigned(value) {
	if (arguments.length > 1) value = arguments[1];
	return [value, arguments[0]];
}
function self() {
	return typeof arguments.callee;
}
function receiver() {
	return arguments.length === 0 ? this === globalThis : this;
}
function shadowed(arguments) {
	return arguments.length;
}
function run() {
	const seen = [];
	for (let i = 0; i < 2; i++)
		seen.push(
			aliased(i),
			aliased(i, i),
			reads(i),
			reads(i, i),
			reads(),
			assigned(i),
			assigned(i, 9),
			self(),
			receiver(),
			shadowed([i, i]),
		);
	return seen;
}
out("sloppy", run());

function strict(value) {
	"use strict";
	value = 5;
	return [value, arguments[0], arguments.length];
}
function runStrict() {
	const seen = [];
	for (let i = 0; i < 2; i++) seen.push(strict(i), strict(), strict(i, i));
	return seen;
}
out("strict", runStrict());

// A missing argument is looked up on the prototype of the object.
Object.prototype[1] = "inherited";
function second() {
	return arguments[1];
}
function runSecond() {
	const seen = [];
	for (let i = 0; i < 2; i++) seen.push(second(i), second(i, i));
	return seen;
}
const seconds = runSecond();
delete Object.prototype[1];
out("inherited", seconds);
module.exports = { run };

console.log(log.join("\n"));
