const collect = globalThis.__mal_collect_garbage ?? globalThis.gc;

function grow(object, start, end) {
	for (let i = start; i < end; i++) object["field" + i] = { value: i };
}

switch (process.env.OBJECT_GROWTH_CASE) {
	case "fields": {
		const proto = { inherited: 11 };
		const small = { seed: { value: 13 } };
		const wide = { a: 1, b: 2, c: 3, d: 4, seed: { value: 17 } };
		collect();
		for (const object of [small, wide]) {
			grow(object, 0, 10);
			Object.setPrototypeOf(object, proto);
			const key = Symbol("extra");
			Object.defineProperty(object, key, { value: { value: 19 } });
			collect();
			console.log(
				JSON.stringify([
					Object.keys(object),
					object.seed.value,
					object.field0.value,
					object.field9.value,
					object[key].value,
					object.inherited,
				]),
			);
		}
		break;
	}
	case "dictionary": {
		const object = { seed: { value: 13 }, removed: 17 };
		grow(object, 0, 12);
		delete object.removed;
		delete object.field3;
		object.field3 = { value: 23 };
		grow(object, 12, 80);
		delete object.field30;
		Object.defineProperty(object, "computed", {
			enumerable: true,
			get() {
				return this.seed.value + this.field79.value;
			},
		});
		object.field30 = { value: 29 };
		collect();
		console.log(
			JSON.stringify([
				Object.keys(object),
				object.field3.value,
				object.field30.value,
				object.field79.value,
				Object.getOwnPropertyDescriptor(object, "field79"),
				object.computed,
			]),
		);
		break;
	}
	case "dictionary-compaction": {
		class Record {
			#mark = 53;
			get mark() {
				return this.#mark;
			}
		}

		const object = new Record();
		grow(object, 0, 96);
		Object.defineProperty(object, "right", {
			enumerable: true,
			get() {
				return this.field79.value + this.mark;
			},
		});
		object[4294967294] = "last index";
		let result = 0;
		for (let cycle = 0; cycle < 6; cycle++) {
			for (let step = 0; step < 96; step++) {
				const key = "field" + ((step * 37) % 96);
				result += object[key].value + object.right;
				delete object[key];
				object[key] = { value: cycle * 96 + step };
				if (step % 8 === 0) {
					Object.defineProperty(object, "temporary", {
						configurable: true,
						get() {
							return step;
						},
					});
					result += object.temporary;
					delete object.temporary;
				}
			}
			collect();
		}
		console.log(
			JSON.stringify([
				result,
				object.mark,
				object.right,
				Object.keys(object),
				Object.getOwnPropertyDescriptor(object, "field79"),
			]),
		);
		break;
	}
	case "churn": {
		const survivors = [];
		let total = 0;
		for (let i = 0; i < 192; i++) {
			const object = { index: i };
			grow(object, 0, 9);
			total += object.field8.value + object.index;
			if (i % 16 === 0) survivors.push(object);
		}
		collect();
		console.log(
			JSON.stringify([
				total,
				survivors.map((record) => [record.index, record.field0.value]),
			]),
		);
		break;
	}
	case "freeze": {
		const object = {};
		grow(object, 0, 9);
		Object.freeze(object);
		collect();
		console.log(
			JSON.stringify([
				Object.isFrozen(object),
				Reflect.set(object, "extra", 17),
				Reflect.set(object, "field8", 19),
				Reflect.deleteProperty(object, "field0"),
				Object.getOwnPropertyDescriptor(object, "field8"),
			]),
		);
		break;
	}
	case "integrity": {
		class Record {
			#count = 0;
			increment() {
				return ++this.#count;
			}
		}
		const record = new Record();
		for (let i = 0; i < 80; i++) {
			Object.defineProperty(record, "fixed" + i, { value: i });
		}
		const key = Symbol("mutable");
		Object.defineProperty(record, key, { writable: true });
		let getterCalls = 0;
		Object.defineProperty(record, "computed", {
			configurable: true,
			get() {
				return ++getterCalls;
			},
		});
		record[42] = 1;
		Object.preventExtensions(record);
		const observe = () =>
			console.log(Object.isSealed(record), Object.isFrozen(record), getterCalls);
		observe();
		delete record[42];
		Object.defineProperty(record, "computed", { configurable: false });
		observe();
		Object.defineProperty(record, key, { writable: false });
		observe();
		console.log(record.increment());
		break;
	}
	default:
		throw new Error("Unknown object growth case");
}
