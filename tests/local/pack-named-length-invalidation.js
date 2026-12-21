function readLength(receiver) {
	return receiver.length;
}

function readRepeatedly(receiver) {
	let value;
	let checksum = 0;
	for (let i = 0; i < 32; i++) {
		value = readLength(receiver);
		checksum += value ?? -1;
	}
	console.log(value, checksum);
}

const array = [];
array.length = 0x80000001;
const callable = (first, second) => first + second;
const ancestor = { length: 7 };
const prototype = Object.create(ancestor);

readRepeatedly("🌊a");
readRepeatedly(array);
readRepeatedly(callable);

callable.extra = 1;
readRepeatedly(callable);
delete callable.length;
Object.setPrototypeOf(callable, prototype);
readRepeatedly(callable);

ancestor.length = 11;
readRepeatedly(callable);

let getterCalls = 0;
Object.defineProperty(prototype, "length", {
	configurable: true,
	get() {
		getterCalls++;
		return this.extra + 15;
	},
});
readRepeatedly(callable);
console.log(getterCalls);

delete prototype.length;
delete ancestor.length;
readRepeatedly(callable);

const replacement = { length: 23 };
(globalThis.__mal_collect_garbage ?? globalThis.gc)();
Object.setPrototypeOf(callable, replacement);
readRepeatedly(callable);

array.length = 2;
readRepeatedly(array);
readRepeatedly("a");
