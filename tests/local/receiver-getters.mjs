class Base {
	get amount() {
		return this.offset;
	}
}
class Counter extends Base {
	get amount() {
		return this.parentAmount() + 1;
	}
	parentAmount() {
		return super.amount;
	}
}
const counter = new Counter();
counter.offset = 4;
const view = {
	get amount() {
		return counter.amount;
	},
};
const plain = { amount: 10 };
function readView() {
	return view.amount;
}
function readCounter() {
	return counter.amount;
}
const readers = [readView, readCounter];
function sample() {
	console.log(readers.map((read) => read()).join(","), counter.parentAmount.call(plain));
}
plain.offset = 8;
sample();
Object.defineProperty(counter, "amount", { value: 16, configurable: true });
sample();
delete counter.amount;
let calls = 0;
const replacement = {
	get amount() {
		calls++;
		return this.offset * 2;
	},
};
Object.setPrototypeOf(Counter.prototype, replacement);
sample();
Object.defineProperty(replacement, "amount", { get: undefined, configurable: true });
sample();
Object.defineProperty(view, "amount", { value: 30 });
Object.setPrototypeOf(
	Counter.prototype,
	new Proxy(plain, {
		get(target, key, receiver) {
			calls++;
			return Reflect.get(target, key, receiver);
		},
	}),
);
sample();
console.log(calls);

function makeReader(offset) {
	const record = {
		get amount() {
			return offset;
		},
	};
	return () => record.amount;
}
const captured = [makeReader(2), makeReader(7)];
console.log(captured.map((read) => read()).join(","));

let gauge;
class Gauge extends Base {
	static {
		gauge = new this();
	}
	get amount() {
		return super.amount + 2;
	}
}
gauge.offset = 5;
function readGauge() {
	return gauge.amount;
}
console.log(readGauge());
Object.defineProperty(Gauge.prototype, "amount", {
	get() {
		return this.offset * 10;
	},
	configurable: true,
});
console.log(readGauge());
