const collect = globalThis.__mal_collect_garbage;
if (typeof collect !== "function")
	throw new Error("operation-rows requires MAL_HOST_GC=1");

function spread(source) {
	return { ...source };
}

function read(record) {
	return record.number;
}

function write(record, value) {
	record.count = value;
}

function update(value) {
	return value++;
}

function isArray(candidate) {
	return Array.isArray(candidate);
}

function weakCandidate() {
	const proxy = new Proxy([], {});
	if (!isArray(proxy)) throw new Error("Proxy over an Array was not recognized");
	return new WeakRef(proxy);
}

const cases = {
	getter() {
		const record = {
			held: { name: "live" },
			get number() {
				collect();
				return 17;
			},
		};
		const held = record.held;
		console.log(read(record), held === record.held, held.name);
	},
	setter() {
		const parent = {
			set count(value) {
				this.saved = value;
			},
		};
		const receiver = { __proto__: parent };
		const value = { tag: "set" };
		write(receiver, value);
		value.tag = "updated";
		console.log(
			receiver.saved === value,
			receiver.saved.tag,
			Object.hasOwn(receiver, "count"),
		);
	},
	conversion() {
		let hits = 0;
		const value = {
			valueOf() {
				hits++;
				return hits + 10;
			},
		};
		console.log(update(value), update(4), hits);
	},
	proxy() {
		const calls = [];
		const receiver = new Proxy(
			{ key: 6 },
			{
				ownKeys() {
					calls.push("keys");
					return ["key"];
				},
				getOwnPropertyDescriptor(target, key) {
					calls.push("descriptor");
					return Reflect.getOwnPropertyDescriptor(target, key);
				},
				get(target, key) {
					calls.push("get");
					return target[key] + 1;
				},
			},
		);
		const copy = spread(receiver);
		console.log(copy.key, copy === receiver, calls.join(","));
	},
	throwingSpread() {
		const reason = { name: "broken getter" };
		try {
			spread({
				get value() {
					throw reason;
				},
			});
			console.log("missed");
		} catch (error) {
			console.log(error === reason, error.name);
		}
	},
	throwingAssignment() {
		const value = 5;
		try {
			value = 6;
		} catch (error) {
			console.log(error instanceof TypeError, value);
		}
	},
	suspension() {
		async function wait(thenable) {
			const held = { value: 7 };
			return held.value + (await thenable);
		}
		const completion = wait({
			get then() {
				console.log("then");
				return (resolve) => {
					collect();
					resolve(2);
				};
			},
		});
		console.log("suspended");
		completion.then((value) => console.log(value));
	},
	revocation() {
		const { proxy, revoke } = Proxy.revocable([], {});
		revoke();
		try {
			isArray(proxy);
		} catch (error) {
			console.log(error instanceof TypeError);
		}
	},
	retention() {
		const held = new Proxy([], {});
		const heldRef = new WeakRef(held);
		setTimeout(() => {
			const dropped = weakCandidate();
			setTimeout(() => {
				collect();
				console.log(dropped.deref() === undefined, heldRef.deref() === held);
			}, 0);
		}, 0);
	},
};

cases[process.env.MAL_OPERATION_ROW_CASE]();
