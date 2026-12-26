// One site alternates between instances of a class and of a subclass that overrides its
// getter and setter. Every access calls the accessor its own receiver's chain resolves,
// also after either chain changes.

class Meter {
	constructor(value) {
		this.value = value;
	}
	get reading() {
		return this.value + 1;
	}
	set reading(next) {
		this.value = next;
	}
}

class TunedMeter extends Meter {
	get reading() {
		return this.value * 3;
	}
	set reading(next) {
		this.value = next * 2;
	}
}

const meters = [new Meter(1), new TunedMeter(2)];

function readAll() {
	let total = 0;
	for (let index = 0; index < meters.length; index++) total += meters[index].reading;
	return total;
}

function writeAll(next) {
	for (let index = 0; index < meters.length; index++) meters[index].reading = next;
	return meters.map((meter) => meter.value).join("/");
}

const lines = [];
const rounds = 5000;
let total = 0;
let written = "";
if (process.env.MAL_PERF_CONTROL === "1") globalThis.__mal_reset_perf_stats();
for (let round = 0; round < rounds; round++) {
	total += readAll();
	written = writeAll(round & 7);
}
lines.push(`overridden ${rounds} rounds ${total} written ${written}`);

Object.defineProperty(TunedMeter.prototype, "reading", {
	get() {
		return -this.value;
	},
	set(next) {
		this.value = next - 100;
	},
	configurable: true,
});
lines.push(`subclass redefined ${readAll()} ${writeAll(5)} ${readAll()}`);
Object.defineProperty(Meter.prototype, "reading", {
	get() {
		return this.value * 10;
	},
	set(next) {
		this.value = next + 1000;
	},
	configurable: true,
});
lines.push(`base redefined ${readAll()} ${writeAll(6)} ${readAll()}`);
delete TunedMeter.prototype.reading;
lines.push(`override removed ${readAll()} ${writeAll(7)} ${readAll()}`);
class MovedMeter {
	get reading() {
		return "moved";
	}
	set reading(next) {
		this.value = `moved ${next}`;
	}
}
Object.setPrototypeOf(meters[1], MovedMeter.prototype);
lines.push(`moved ${readAll()} ${writeAll(8)}`);
Object.defineProperty(meters[0], "reading", { value: 5, writable: true });
lines.push(`own ${readAll()} ${writeAll(9)} ${readAll()}`);

console.log(lines.join("\n"));
