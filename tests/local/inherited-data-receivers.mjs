import { runInNewContext } from "node:vm";

function meterReader() {
	class Meter {
		constructor(offset) {
			this.offset = offset;
		}
	}
	Object.defineProperty(Meter.prototype, "marker", {
		configurable: true,
		writable: true,
		value: 1,
	});
	function read(receiver) {
		return receiver.marker;
	}
	return { Meter, read };
}

function trial() {
	const { Meter, read } = meterReader();
	const local = new Meter(2);
	const changed = new Meter(3);
	const shadow = new Meter(4);
	const other = runInNewContext(`new (class Meter {
		constructor() { this.offset = 5; }
		get marker() { return this.offset + 10; }
	})`);
	const seen = [];
	const sample = () => {
		for (let i = 0; i < 32; i++) read(local);
		seen.push([read(local), read(changed), read(shadow), read(other)]);
	};
	sample();
	shadow.marker = 6;
	Meter.prototype.marker = 7;
	sample();
	delete Meter.prototype.marker;
	Object.setPrototypeOf(changed, { marker: 8 });
	sample();
	Object.defineProperty(Meter.prototype, "marker", {
		get() {
			return { offset: this.offset };
		},
	});
	Object.setPrototypeOf(
		changed,
		new Proxy(Meter.prototype, {
			get(target, key, receiver) {
				return Reflect.get(target, key, receiver).offset + 20;
			},
		}),
	);
	sample();
	return seen;
}

console.log(JSON.stringify(trial()));
