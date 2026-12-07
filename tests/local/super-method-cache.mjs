function scenario(rounds, offset) {
	const events = [];
	const receiver = {
		offset,
		run() {
			throw new Error("own method");
		},
	};
	class Base {
		run(n) {
			return this.offset + n;
		}
	}
	class Middle extends Base {}
	class Child extends Middle {
		invoke(key, n) {
			return super[key](n);
		}
	}
	const invoke = Child.prototype.invoke.bind(receiver);
	let sum = 0;
	for (let i = 0; i < rounds; ++i) sum += invoke("run", i);
	events.push(sum);
	Base.prototype.run = function (n) {
		return this.offset - n;
	};
	events.push(invoke("run", 2));
	Middle.prototype.run = function (n) {
		return this.offset * n;
	};
	events.push(invoke("run", 3));
	delete Middle.prototype.run;
	events.push(invoke("run", 4));
	const other = {
		get run() {
			events.push(this === receiver);
			return function (n) {
				return this.offset * 10 + n;
			};
		},
	};
	Object.setPrototypeOf(Middle.prototype, other);
	events.push(invoke("run", 5));
	Object.setPrototypeOf(Child.prototype, Base.prototype);
	events.push(invoke("run", 6));
	const key = {
		[Symbol.toPrimitive]() {
			Object.setPrototypeOf(Child.prototype, other);
			return "run";
		},
	};
	events.push(invoke(key, 7), invoke("run", 8));
	Object.defineProperty(other, "run", {
		get() {
			throw new RangeError();
		},
	});
	try {
		invoke("run", 9);
	} catch (error) {
		events.push(error.name);
	}
	class StaticBase {
		static read() {
			return this.offset;
		}
	}
	class StaticChild extends StaticBase {
		static forward() {
			return super.read();
		}
	}
	const forward = StaticChild.forward.bind(receiver);
	events.push(forward(), forward());
	Object.setPrototypeOf(StaticChild, {
		read() {
			return -this.offset;
		},
	});
	events.push(forward());
	console.log(JSON.stringify(events));
}

function writeOnHome(rounds) {
	const home = {
		__proto__: {
			read(n) {
				return this.value + n;
			},
		},
		value: 0,
		step(n) {
			this.value++;
			return super.read(n);
		},
	};
	let total = 0;
	for (let i = 0; i < rounds; ++i) total += home.step(i);
	console.log(total, home.value);
}

function nativeWriteToHolder() {
	const base = { length: "2" };
	const home = {
		__proto__: base,
		read() {
			return super.length;
		},
	};
	const values = [];
	for (let i = 0; i < 4; ++i) {
		values.push(home.read());
		if (i === 1) Array.prototype.push.call(base);
	}
	console.log(JSON.stringify(values));
}

nativeWriteToHolder();
scenario(2, 11);
scenario(2, 17);
writeOnHome(Number(process.env.SUPER_METHOD_ROUNDS));
