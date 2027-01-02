function assignFresh(source) {
	return Object.assign({}, source);
}
function assignLiteral(value) {
	const target = {};
	const returned = Object.assign(target, { first: value & 31, second: (value + 1) & 31 });
	return [returned === target, target, returned];
}
function hasOwn(source, key) {
	return Object.hasOwn(source, key);
}
const scenarios = {
	trailingValues() {
		const events = [];
		function evaluate(value) {
			events.push(["evaluate", value]);
			return value;
		}
		const first = {
			get start() {
				events.push(["read", "start"]);
				return 0;
			},
		};
		const target = new Proxy(function target() {}, {
			set(object, key, value, receiver) {
				events.push(["store", key]);
				globalThis.__mal_collect_garbage?.();
				return Reflect.set(object, key, value, receiver);
			},
		});
		const assigned = Object.assign(target, first, {
			4294967294: evaluate(4),
			end: evaluate(1),
			2: evaluate(2),
			end: evaluate(3),
			method() {
				return this[2];
			},
		});
		return [events, assigned === target, assigned.end, assigned.method()];
	},
	typedArrayThrow() {
		const target = new Uint8Array(1);
		let message;
		try {
			Object.assign(target, {
				0: {
					valueOf() {
						throw new Error("coercion");
					},
				},
				after: 3,
			});
		} catch (error) {
			message = error.message;
		}
		return [message, Object.hasOwn(target, "after")];
	},
	literalSetterMutation() {
		const original = Object.assign;
		const events = [];
		Object.defineProperty(Object.prototype, "first", {
			configurable: true,
			set(value) {
				events.push(value);
				Object.assign = (_target, source) => ({ replaced: source.second });
				globalThis.__mal_collect_garbage?.();
			},
		});
		try {
			return [assignLiteral(7), assignLiteral(11), events];
		} finally {
			Object.assign = original;
			delete Object.prototype.first;
		}
	},
	assignReplacedBeforeFirst() {
		const original = Object.assign;
		Object.assign = (target, source) => ({ replaced: source, target });
		try {
			return [assignFresh({ first: 5 }), assignLiteral(7)];
		} finally {
			Object.assign = original;
		}
	},
	assignReplacedAfterWarmup() {
		const warm = [assignFresh({ first: 3 }), assignLiteral(5)];
		const original = Object.assign;
		Object.assign = (target, source) => ({ replaced: source, target });
		try {
			return [warm, assignFresh({ first: 7 }), assignLiteral(11)];
		} finally {
			Object.assign = original;
		}
	},
	assignArgumentMutation() {
		const original = Object.assign;
		let calls = 0;
		function argument() {
			Object.assign = () => {
				calls++;
				return { replaced: true };
			};
			return 13;
		}
		function copy() {
			return Object.assign({}, { first: argument() });
		}
		try {
			return [copy(), copy(), calls];
		} finally {
			Object.assign = original;
		}
	},
	assignGetterMutation() {
		const warm = [assignFresh({ first: 3 }), assignLiteral(5)];
		const descriptor = Object.getOwnPropertyDescriptor(Object, "assign");
		let reads = 0;
		Object.defineProperty(Object, "assign", {
			configurable: true,
			get() {
				reads++;
				return (target, source) => ({ replaced: source, target });
			},
		});
		try {
			return [warm, assignFresh({ first: 7 }), assignLiteral(11), reads];
		} finally {
			Object.defineProperty(Object, "assign", descriptor);
		}
	},
	assignSourceGetterMutation() {
		const original = Object.assign;
		const source = {
			get first() {
				globalThis.__mal_collect_garbage?.();
				Object.assign = () => ({ replaced: true });
				return 17;
			},
		};
		try {
			return [assignFresh(source), assignFresh(source)];
		} finally {
			Object.assign = original;
		}
	},
	namespaceReplacedAfterWarmup() {
		const warm = [
			assignFresh({ first: 3 }),
			assignLiteral(5),
			hasOwn({ first: 3 }, "first"),
		];
		const original = Object;
		globalThis.Object = {
			assign: (target, source) => ({ replaced: source, target }),
			hasOwn: () => "replaced",
		};
		try {
			return [warm, assignFresh({ first: 7 }), assignLiteral(11), hasOwn({}, "first")];
		} finally {
			globalThis.Object = original;
		}
	},
	hasOwnReplacedBeforeFirst() {
		const original = Object.hasOwn;
		Object.hasOwn = () => "replaced";
		try {
			return hasOwn({ first: 3 }, "first");
		} finally {
			Object.hasOwn = original;
		}
	},
	hasOwnReplacedAfterWarmup() {
		const warm = hasOwn({ first: 3 }, "first");
		const original = Object.hasOwn;
		Object.hasOwn = () => "replaced";
		try {
			return [warm, hasOwn({}, "first")];
		} finally {
			Object.hasOwn = original;
		}
	},
	hasOwnKeyMutation() {
		const original = Object.hasOwn;
		const key = {
			[Symbol.toPrimitive]() {
				Object.hasOwn = () => "replaced";
				return "first";
			},
		};
		try {
			return [hasOwn({ first: 3 }, key), hasOwn({}, key)];
		} finally {
			Object.hasOwn = original;
		}
	},
	freshCopies() {
		const events = [],
			token = Symbol("token"),
			retained = { value: 23 };
		const ordered = {
			get last() {
				events.push("last");
				globalThis.__mal_collect_garbage?.();
				return retained;
			},
			get 7() {
				events.push("7");
				return 7;
			},
			get 1() {
				events.push("1");
				return 1;
			},
			get [token]() {
				events.push("symbol");
				return 29;
			},
		};
		Object.defineProperty(ordered, "hidden", { value: 31 });
		const sources = [
			{ id: 1, value: retained },
			{ value: retained, id: 2, extra: 3 },
			Object.freeze({ id: 3, value: retained }),
			ordered,
			null,
			undefined,
			"ab",
		];
		const output = [];
		for (let index = 0; index < sources.length * 3; index++) {
			const source = sources[index % sources.length];
			const copy = (index & 1) === 0 ? Object.assign({}, source) : { ...source };
			globalThis.__mal_collect_garbage?.();
			output.push([
				copy !== source,
				Reflect.ownKeys(copy).map(String),
				copy.value === retained,
				copy.last === retained,
				copy[token],
				Object.hasOwn(copy, "hidden"),
				Object.getOwnPropertyDescriptor(copy, "id"),
			]);
		}
		const target = {};
		globalThis.__mal_collect_garbage?.();
		const wide = Object.fromEntries(
			Array.from({ length: 92 }, (_, i) => ["field-" + i, i]),
		);
		wide[token] = { retained };
		Object.freeze(wide);
		const wideCopy = Object.assign(target, wide);
		globalThis.__mal_collect_garbage?.();
		wideCopy["field-91"] = -1;
		const proto = { inherited: "dictionary prototype" };
		const assigned = assignFresh({ ...wide, ["__proto__"]: proto });
		output.push([
			Reflect.ownKeys(wideCopy).map(String),
			wideCopy["field-91"],
			wide["field-91"],
			wideCopy === target,
			wideCopy[token].retained === retained,
			Object.getPrototypeOf(assigned) === proto,
			Object.hasOwn(assigned, "__proto__"),
			assigned.inherited,
		]);
		return [events, output];
	},
	freshSetterAfterWarmup() {
		const source = { revision: 7 },
			before = assignFresh(source),
			events = [];
		const wide = Object.fromEntries(
			Array.from({ length: 92 }, (_, i) => ["field-" + i, i]),
		);
		wide.revision = 8;
		const beforeWide = assignFresh(wide);
		Object.defineProperty(Object.prototype, "revision", {
			configurable: true,
			set(value) {
				events.push([value, Object.keys(this)]);
				globalThis.__mal_collect_garbage?.();
			},
		});
		try {
			const narrow = assignFresh(source);
			const afterWide = assignFresh(wide);
			return [
				before,
				Object.keys(narrow),
				beforeWide.revision,
				Object.hasOwn(afterWide, "revision"),
				afterWide["field-91"],
				events,
			];
		} finally {
			delete Object.prototype.revision;
		}
	},
	ordinary() {
		const target = { first: 1 };
		const returned = Object.assign(target, { revision: 17, active: true, label: "item" });
		return [returned === target, target];
	},
	setters() {
		const events = [];
		const target = Object.create({
			set first(value) {
				events.push(["set:first", value]);
			},
			set second(value) {
				events.push(["set:second", value]);
			},
		});
		Object.assign(target, {
			first: (events.push("value:first"), 11),
			second: (events.push("value:second"), 22),
		});
		return events;
	},
	throw() {
		const events = [];
		const target = Object.create({
			set first(value) {
				this.saved = value;
				events.push("first");
			},
			set second(_value) {
				events.push("second");
				throw "stopped";
			},
			set third(_value) {
				events.push("third");
			},
		});
		let error;
		try {
			Object.assign(target, { first: 11, second: 22, third: 33 });
		} catch (value) {
			error = value;
		}
		return [error, events, target.saved];
	},
	frozen() {
		const target = Object.freeze({ first: 1 });
		let error;
		try {
			Object.assign(target, { first: 2 });
		} catch (value) {
			error = value.name;
		}
		return [error, target.first];
	},
	proxy() {
		const events = [],
			object = {};
		const target = new Proxy(object, {
			set(receiver, key, value) {
				events.push([key, value]);
				return Reflect.set(receiver, key, value);
			},
		});
		const returned = Object.assign(target, { first: 11, second: false });
		return [returned === target, events, object];
	},
	refused() {
		const target = new Proxy(
			{},
			{
				set() {
					return false;
				},
			},
		);
		try {
			Object.assign(target, { first: 11 });
		} catch (error) {
			return error.name;
		}
	},
	primitive() {
		const target = Object.assign(3, { revision: 7 });
		return [typeof target, Number(target), target.revision];
	},
	accessors() {
		const events = [];
		const target = Object.assign(
			{},
			{
				get first() {
					events.push("first");
					return 11;
				},
				get second() {
					events.push("second");
					return 22;
				},
			},
		);
		return [events, target];
	},
	escaped() {
		const source = { first: 11, second: 22 };
		globalThis.assignSource = source;
		const target = Object.create({
			set first(_value) {
				globalThis.assignSource.second = 41;
			},
		});
		Object.assign(target, source);
		return target.second;
	},
	objects() {
		const first = { token: 7 },
			second = { token: 9 };
		const target = Object.assign({}, { first, second });
		return [
			target.first === first,
			target.second === second,
			target.first.token + target.second.token,
		];
	},
	specialValues() {
		const target = Object.assign(
			{},
			{
				negative: -0,
				nan: NaN,
				infinite: Infinity,
				empty: null,
				absent: undefined,
				large: 12345678901234567890n,
			},
		);
		return [
			Object.is(target.negative, -0),
			Number.isNaN(target.nan),
			String(target.infinite),
			target.empty,
			Object.hasOwn(target, "absent"),
			String(target.large),
		];
	},
	keys() {
		const symbol = Symbol("key"),
			target = {};
		Object.assign(target, { 2: 22, 1: 11, name: 3, [symbol]: 4 });
		return [Object.keys(target), target[symbol]];
	},
	prototype() {
		const prototype = { inherited: 7 },
			target = {};
		Object.assign(target, { ["__proto__"]: prototype });
		return [
			Object.getPrototypeOf(target) === prototype,
			target.inherited,
			Object.hasOwn(target, "__proto__"),
		];
	},
	plainSources() {
		const first = { a: 1, b: 2 };
		const target = Object.assign({}, first, { b: 3, c: 4 }, null, { toString: 5 });
		first.a = 9;
		return [
			Object.keys(target),
			target.a,
			target.b,
			target.c,
			Object.hasOwn(target, "toString"),
		];
	},
	hiddenTarget() {
		const target = {};
		Object.defineProperty(target, "hidden", {
			value: 1,
			writable: true,
			enumerable: false,
			configurable: true,
		});
		Object.assign(target, { hidden: 2, shown: 3 });
		return [Object.keys(target), target.hidden];
	},
	sharedPrototype() {
		const base = { kept: 1 };
		const child = Object.create(base);
		const before = child.added;
		Object.assign(base, { added: 2 });
		return [before, child.added, child.kept];
	},
	mutable() {
		Object.assign = (target, source) => [target.original, source.revision, "custom"];
		return Object.assign({ original: 3 }, { revision: 11 });
	},
	objectPrototypeSetter() {
		const events = [];
		Object.defineProperty(Object.prototype, "revision", {
			configurable: true,
			set(value) {
				events.push(value);
			},
		});
		const target = Object.assign({ id: 1 }, { revision: 7, label: "row" });
		return [events, Object.keys(target)];
	},
	objectPrototypeSetterAfterWarmup() {
		const events = [];
		const assignRow = (index) =>
			Object.assign({ id: index }, { revision: index, label: "row" });
		const before = [];
		for (let index = 0; index < 4; index++) before.push(Object.keys(assignRow(index)));
		Object.defineProperty(Object.prototype, "revision", {
			configurable: true,
			set(value) {
				events.push(value);
			},
		});
		return [before, Object.keys(assignRow(9)), events];
	},
	objectPrototypeReadonly() {
		const target = { id: 1 };
		Object.assign(target, { toString: 4 });
		Object.defineProperty(Object.prototype, "toString", { writable: false });
		const fresh = { id: 2 };
		let error;
		try {
			Object.assign(fresh, { toString: 5 });
		} catch (value) {
			error = value.name;
		}
		return [target.toString, error, Object.hasOwn(fresh, "toString")];
	},
	objectPrototypeField() {
		Object.prototype.polyfilled = 1;
		const target = Object.assign({ id: 1 }, { polyfilled: 2, label: "row" });
		return [Object.keys(target), target.polyfilled, Object.prototype.polyfilled];
	},
	repeatedNames() {
		const extend = (target, index) =>
			Object.assign(target, {
				alpha: index,
				bravo: [index],
				charlie: { index },
				delta: `row ${index}`,
				echo: index / 2,
				foxtrot: null,
				golf: undefined,
				hotel: index % 2 === 0,
				india: () => index,
				juliet: BigInt(index),
				kilo: -index,
			});
		const kept = [];
		for (let index = 0; index < 40; index++) {
			kept.push(extend({ id: index }, index));
			kept.push(extend((first, second) => first + second + index, index));
			kept.push(
				extend(function named() {
					return index;
				}, index),
			);
		}
		return kept.map((target) => [
			Reflect.ownKeys(target).filter((key) => key !== "arguments" && key !== "caller"),
			target.alpha,
			target.bravo,
			target.charlie,
			target.delta,
			target.echo,
			target.foxtrot,
			target.golf === undefined,
			target.hotel,
			target.india(),
			String(target.juliet),
			target.kilo,
		]);
	},
	repeatedOtherTargets() {
		const extend = (target, index) => {
			try {
				return Object.assign(target, { first: index, second: [index] }) === target;
			} catch (error) {
				return error.name;
			}
		};
		const marker = Symbol("marker");
		const events = [];
		const inherits = {
			set second(value) {
				events.push(value);
			},
		};
		class Stamp {
			constructor(target) {
				return target;
			}
		}
		class Secret extends Stamp {
			#value = 7;
			static read(target) {
				return target.#value;
			}
		}
		const parent = { id: 3 };
		const child = Object.create(parent);
		const targets = {
			frozen: () => Object.freeze({ id: 1 }),
			sealed: () => Object.seal({ id: 1 }),
			closed: () => Object.preventExtensions({ id: 1 }),
			inherits: () => Object.setPrototypeOf({ id: 1 }, inherits),
			bare: () => Object.setPrototypeOf({ id: 1 }, null),
			symbol: () => ({ id: 1, [marker]: 2 }),
			numbered: () => ({ id: 1, 4: "four", 2: "two" }),
			present: () => ({ id: 1, second: 2 }),
			array: () => ["zero"],
			date: () => new Date(0),
			secret: () => new Secret({ id: 1 }),
			proxy: () => new Proxy({ id: 1 }, {}),
			parent: () => parent,
		};
		const before = [child.first, child.second];
		const results = [];
		for (const [name, make] of Object.entries(targets)) {
			for (let index = 0; index < 4; index++) extend({ id: index }, index);
			for (let index = 0; index < 3; index++) {
				const target = make();
				const outcome = extend(target, index);
				results.push([
					name,
					outcome,
					Reflect.ownKeys(target).map(String),
					target.first,
					target.second,
					name === "secret" && Secret.read(target),
				]);
			}
		}
		return [results, events, before, child.first, child.second];
	},
	repeatedChangedPrototype() {
		const events = [];
		const extend = (target, index) => {
			try {
				Object.assign(target, { first: index, second: index + 1, third: index + 2 });
			} catch (error) {
				events.push(error.name);
			}
			return Object.entries(target);
		};
		const changes = [
			(base) =>
				Object.defineProperty(base, "second", {
					set(value) {
						events.push(["setter", value]);
					},
				}),
			(base) => Object.defineProperty(base, "second", { value: 0 }),
			(base) =>
				Object.setPrototypeOf(base, {
					set third(value) {
						events.push(["far", value]);
					},
				}),
			(base) => Object.defineProperty(base, "second", { value: 0, writable: true }),
		];
		return [
			changes.map((change) => {
				const base = { kept: 1 };
				const rows = [];
				for (let index = 0; index < 4; index++)
					rows.push(extend(Object.create(base), index));
				change(base);
				for (let index = 0; index < 3; index++)
					rows.push(extend(Object.create(base), index));
				return rows;
			}),
			events,
		];
	},
	repeatedDefiningSetter() {
		const events = [];
		const base = {
			set first(value) {
				events.push(value);
				Object.defineProperty(this, "first", {
					value: value * 2,
					writable: true,
					enumerable: true,
					configurable: true,
				});
			},
		};
		const rows = [];
		for (let index = 0; index < 6; index++)
			rows.push(
				Object.entries(
					Object.assign(Object.create(base), { first: index, second: index }),
				),
			);
		return [rows, events];
	},
	repeatedFunctionNames() {
		const rows = [];
		const shared = { shared: true };
		for (let index = 0; index < 4; index++) {
			const classic = Object.assign(function () {}, { prototype: shared, extra: index });
			rows.push([new classic().shared, Object.keys(classic), classic.extra]);
			const arrow = Object.assign(() => {}, { prototype: shared, extra: index });
			rows.push([arrow.prototype === shared, Object.keys(arrow), arrow.extra]);
			const named = () => {};
			try {
				Object.assign(named, { extra: index, name: "renamed", after: index });
			} catch (error) {
				rows.push([error.name]);
			}
			rows.push([named.name, Object.keys(named)]);
		}
		return rows;
	},
	repeatedFunctionSetter() {
		const events = [];
		const extend = (index) => Object.assign(() => index, { first: index, second: index });
		const rows = [];
		for (let index = 0; index < 4; index++) rows.push(Object.keys(extend(index)));
		Object.defineProperty(Function.prototype, "second", {
			configurable: true,
			set(value) {
				events.push(value);
			},
		});
		try {
			for (let index = 0; index < 3; index++) rows.push(Object.keys(extend(index)));
		} finally {
			delete Function.prototype.second;
		}
		rows.push(Object.keys(extend(9)));
		return [rows, events];
	},
};
console.log(JSON.stringify(scenarios[process.env.LITERAL_ASSIGN_CASE || "ordinary"]()));
