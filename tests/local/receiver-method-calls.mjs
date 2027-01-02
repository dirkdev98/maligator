function prepareReader() {
	class Tray {
		constructor(...items) {
			this.at = 0;
			this.remaining = items.length;
			for (let index = 0; index < items.length; index++) this[index] = items[index];
		}

		drain() {
			return read(this);
		}

		length() {
			return this.remaining;
		}

		shift() {
			const value = this[this.at];
			delete this[this.at++];
			this.remaining--;
			return value;
		}
	}

	function read(receiver) {
		const values = [];
		while (receiver.length()) {
			const value = receiver.shift();
			if (typeof value === "function") values.push(value(receiver));
			else if (value === undefined) break;
			else values.push(value);
		}
		return values;
	}

	for (let round = 0; round < 64; round++) new Tray("sealed", () => "ready").drain();
	return { Tray, read };
}

const { Tray, read } = prepareReader();
const seen = [read(new Tray("data", (receiver) => receiver.remaining))];
const nominal = Tray.prototype.shift;
const custom = new Tray("hidden");
Object.defineProperty(custom, "shift", {
	value() {
		this.remaining = 0;
		return "shadow";
	},
});
seen.push(read(custom));
Tray.prototype.shift = function () {
	return `replacement ${nominal.call(this)}`;
};
seen.push(read(new Tray("data")));
const other = Object.setPrototypeOf(new Tray("data"), {
	length: Tray.prototype.length,
	shift() {
		this.remaining = 0;
		return "reparented";
	},
});
seen.push(read(other));
const rejected = (object) => {
	try {
		read(object);
		return false;
	} catch (error) {
		return error instanceof TypeError;
	}
};
seen.push(rejected(Object.setPrototypeOf([1], Tray.prototype)));
delete Tray.prototype.shift;
seen.push(rejected(new Tray("data")));
Object.defineProperty(Tray.prototype, "shift", {
	get() {
		const label = { value: "getter" };
		return function () {
			this.remaining = 0;
			return label.value;
		};
	},
});
const proxy = new Proxy(Tray.prototype, {
	get(target, key, receiver) {
		return key === "shift" ? nominal : Reflect.get(target, key, receiver);
	},
});
seen.push(read(new Tray("data")), read(Object.setPrototypeOf(new Tray("proxy"), proxy)));
console.log(JSON.stringify(seen));
