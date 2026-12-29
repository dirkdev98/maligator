// Calls through Function.prototype.call and apply forward to their receiver, keeping the
// builtins' receiver binding, list creation, TypeErrors and class-constructor checks.
import { notesReceiver } from "./array-callbacks-sloppy.cjs";

function add(a, b) {
	return this.base + a + b;
}
const host = { base: 10 };
const log = [
	add.call(host, 1, 2),
	Math.max.call(null, 3, 9),
	Object.prototype.hasOwnProperty.call(host, "base"),
];
const call = Function.prototype.call;
log.push(call.call(add, host, 4, 5));
try {
	call.call(42);
} catch (error) {
	log.push(error.constructor.name);
}
function strictReceiver() {
	return typeof this;
}
log.push(strictReceiver.call(7), strictReceiver.call(undefined));
const sloppyReceiver = notesReceiver((...receiver) => log.push(receiver));
sloppyReceiver.call(7);
sloppyReceiver.call(undefined);
class K {}
try {
	K.call({});
} catch (error) {
	log.push(error.constructor.name);
}
const bound = add.bind(host, 100);
log.push(bound.call(null, 1));
function count() {
	return `${arguments.length}:${Array.prototype.join.call(arguments, "|")}`;
}
function forward() {
	return add.apply(this, arguments);
}
const allocating = {
	length: 3,
	get 0() {
		return { value: "a" }.value;
	},
	1: "b",
	get 2() {
		return ["c", "d"].join("");
	},
};
log.push(
	add.apply(host, [1, 2]),
	forward.call(host, 3, 4),
	count.apply(null),
	count.apply(null, null),
	count.apply(null, allocating),
	count.apply(null, [1, , 3]),
	count.apply(
		null,
		Array.from({ length: 20 }, (_, index) => index),
	),
	Math.max.apply(null, [3, 9, 4]),
	strictReceiver.apply(7, []),
	bound.apply(null, [2]),
);
sloppyReceiver.apply(7, []);
sloppyReceiver.apply(undefined, []);
const wideArgs = Array.from({ length: 20 }, (_, index) => index);
wideArgs[0] = true;
function tailAfterReentry(reenter) {
	if (!reenter) return arguments[19];
	wideArgs[0] = false;
	const nested = tailAfterReentry.apply(null, wideArgs);
	wideArgs[19] = -1;
	wideArgs.length = 0;
	return [nested, arguments[19]];
}
log.push(tailAfterReentry.apply(null, wideArgs));
for (const attempt of [
	() => add.apply(host, 5),
	() => Function.prototype.apply.call(42),
	() => K.apply({}),
]) {
	try {
		attempt();
	} catch (error) {
		log.push(error.constructor.name);
	}
}
console.log(log.join(","));
