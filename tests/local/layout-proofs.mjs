// Breaks what a layout proof counts on. The output has to be that of Node.
const out = [];
const log = (...parts) =>
	out.push(
		parts
			.map((part) =>
				typeof part === "string" ? part : (JSON.stringify(part) ?? String(part)),
			)
			.join(" "),
	);

class Token {
	constructor(type, value, start, end) {
		this.type = type;
		this.value = value;
		this.start = start;
		this.end = end;
	}
	span() {
		return this.end - this.start;
	}
	describe() {
		return `${this.type}:${this.value}@${this.start}-${this.end}`;
	}
	shift(by) {
		this.start += by;
		this.end += by;
		return this;
	}
	swap(other) {
		const start = this.start;
		this.start = other.start;
		other.start = start;
		const end = this.end;
		this.end = other.end;
		other.end = end;
	}
	through(callback) {
		const before = this.type + this.value;
		callback(this);
		const after = this.type + this.value + this.start + this.end;
		return `${before}|${after}`;
	}
	loop(times, callback) {
		let sum = 0;
		for (let turn = 0; turn < times; turn++) {
			sum += this.start * 2 + this.end;
			if (turn === 3) callback(this);
			sum += this.start + this.end;
			this.end = this.end + 1;
		}
		return sum;
	}
	guarded(callback) {
		try {
			const first = this.start + this.end;
			callback(this);
			return first + this.start + this.end;
		} catch (error) {
			return `${error.constructor.name}/${this.type}/${this.value}/${this.start}/${this.end}`;
		}
	}
	store(value) {
		this.value = value;
		this.type = value;
		const kept = this.value;
		this.value = [value];
		return kept === this.type;
	}
}

class Longer extends Token {
	constructor(...rest) {
		super(...rest);
		this.extra = "extra";
		this.more = {};
	}
	all() {
		return [this.type, this.value, this.start, this.end, this.extra];
	}
}

const makers = {
	plain: () => new Token("a", "b", 1, 5),
	longer: () => new Longer("a", "b", 2, 9),
	literal: () =>
		Object.setPrototypeOf({ type: "x", value: "y", start: 3, end: 4 }, Token.prototype),
	otherOrder: () =>
		Object.setPrototypeOf({ end: 10, start: 4, value: "v", type: "t" }, Token.prototype),
	partial: () => Object.setPrototypeOf({ type: "x", value: "y" }, Token.prototype),
	deleted: () => {
		const token = new Token("a", "b", 1, 5);
		delete token.start;
		return token;
	},
	readded: () => {
		const token = new Token("a", "b", 1, 5);
		delete token.start;
		token.start = 7;
		return token;
	},
	deletedLast: () => {
		const token = new Token("a", "b", 1, 5);
		delete token.end;
		token.end = 8;
		return token;
	},
	getter: () => {
		const token = new Token("a", "b", 1, 5);
		Object.defineProperty(token, "start", {
			get() {
				return this.end + 100;
			},
			set(value) {
				this.end = value;
			},
			configurable: true,
		});
		return token;
	},
	readonly: () => {
		const token = new Token("a", "b", 1, 5);
		Object.defineProperty(token, "end", { writable: false });
		return token;
	},
	hidden: () => {
		const token = new Token("a", "b", 1, 5);
		Object.defineProperty(token, "value", { enumerable: false });
		return token;
	},
	frozen: () => Object.freeze(new Token("a", "b", 1, 5)),
	sealed: () => Object.seal(new Token("a", "b", 1, 5)),
	closed: () => Object.preventExtensions(new Token("a", "b", 1, 5)),
	proxy: () =>
		new Proxy(new Token("a", "b", 1, 5), {
			get(target, name, receiver) {
				if (typeof name === "string" && name.length > 5) log("get", name);
				return Reflect.get(target, name, receiver);
			},
		}),
	throws: () => {
		const token = new Token("a", "b", 1, 5);
		Object.defineProperty(token, "end", {
			get() {
				throw new Error("no end");
			},
			configurable: true,
		});
		return token;
	},
	many: () => {
		const token = new Token("a", "b", 1, 5);
		for (let index = 0; index < 60; index++) token[`field${index}`] = index;
		return token;
	},
	array: () =>
		Object.assign(Object.setPrototypeOf([1, 2], Token.prototype), {
			type: "l",
			value: "m",
			start: 1,
			end: 2,
		}),
	func: () =>
		Object.assign(
			Object.setPrototypeOf(function () {}, Token.prototype),
			{ type: "l", value: "m", start: 1, end: 2 },
		),
	inherits: () => Object.create(new Token("a", "b", 1, 5)),
	nullProto: () =>
		Object.assign(Object.create(null), { type: "n", value: "u", start: 1, end: 2 }),
	accessorLiteral: () => ({
		type: "n",
		get value() {
			return this.type + 1;
		},
		start: 1,
		end: 2,
	}),
};

const attacks = {
	nothing() {},
	grow(token) {
		for (let index = 0; index < 40; index++) token[`added${index}`] = index;
		token.start = 50;
	},
	remove(token) {
		delete token.type;
	},
	removeAll(token) {
		for (const name of Object.keys(token)) delete token[name];
	},
	getter(token) {
		Object.defineProperty(token, "start", { get: () => 77, configurable: true });
	},
	freeze(token) {
		Object.freeze(token);
	},
	replaced(token) {
		token.type = "T";
		token.value = "V";
		token.start = 1000;
		token.end = 2000;
	},
	reorder(token) {
		const { type, value, start, end } = token;
		for (const name of ["type", "value", "start", "end"]) delete token[name];
		Object.assign(token, { end, start, value, type });
	},
	proto(token) {
		Object.setPrototypeOf(token, { type: "proto", start: 5 });
	},
	throwing() {
		throw new Error("thrown");
	},
};

const attempt = (name, action) => {
	try {
		log(name, String(action()));
	} catch (error) {
		log(name, "threw", error.constructor.name);
	}
};
const T = Token.prototype;
for (let round = 0; round < 3; round++)
	for (const [made, make] of Object.entries(makers)) {
		attempt(`${made} span`, () => T.span.call(make()));
		attempt(`${made} describe`, () => T.describe.call(make()));
		attempt(`${made} shift`, () => {
			const token = make();
			try {
				T.shift.call(token, 3);
			} finally {
				log(Object.entries(token));
			}
			return token.end;
		});
		attempt(`${made} swap`, () => {
			const [one, other] = [make(), makers.plain()];
			T.swap.call(one, other);
			T.swap.call(other, one);
			return `${one.start} ${one.end} ${other.start} ${other.end}`;
		});
		attempt(`${made} store`, () => {
			const token = make();
			const same = T.store.call(token, "s");
			return same + JSON.stringify(token);
		});
		for (const [attacked, attack] of Object.entries(attacks)) {
			attempt(`${made} through ${attacked}`, () => {
				const token = make();
				return `${T.through.call(token, attack)} ${Object.keys(token).join()}`;
			});
			attempt(`${made} loop ${attacked}`, () => T.loop.call(make(), 7, attack));
			attempt(`${made} guarded ${attacked}`, () => T.guarded.call(make(), attack));
		}
	}
for (const value of [undefined, null, 1, 1.5, "text", true, 10n, Symbol.iterator]) {
	attempt(`primitive ${String(value)}`, () => T.span.call(value));
	attempt(`primitive ${String(value)} shift`, () => T.shift.call(value, 1));
}
attempt("longer all", () => new Longer(1, 2, 3, 4).all());

// By a parameter instead of `this`, and with the object changing between turns.
function total(tokens) {
	let sum = 0;
	for (const token of tokens) {
		sum += token.start + token.end + token.end * token.start;
		token.start = token.end;
	}
	return sum;
}
for (let round = 0; round < 3; round++)
	attempt("total", () =>
		total(
			Object.values(makers)
				.filter(
					(make) =>
						make !== makers.frozen && make !== makers.throws && make !== makers.readonly,
				)
				.map((make) => make()),
		),
	);

function pair(left, right) {
	const before = left.start + right.start;
	left.start = right.end;
	right.start = left.end;
	return [before, left.start, right.start, left.end, right.end, left.type, right.type];
}
{
	const token = new Token("s", "ame", 1, 2);
	log("alias", pair(token, token), Object.entries(token));
}
// An element, a computed name and an accessor in between can each reach the object.
function between(token, holder, key) {
	const first = token.start + token.end;
	const other = holder[key];
	const second = token.start + token.end;
	holder[key] = 1;
	return [first, other, second, token.start + token.end];
}
{
	const token = new Token("s", "ame", 1, 2);
	const holder = {
		get a() {
			delete token.type;
			token.start = 9;
			return 1;
		},
		set a(value) {
			token.end = 90;
			Object.freeze(token);
		},
	};
	log(
		"between",
		between(token, holder, "a"),
		Object.entries(token),
		Object.isFrozen(token),
	);
	const valued = new Token("s", "ame", 1, 2);
	const converted = {
		valueOf() {
			valued.zero = 1;
			delete valued.type;
			for (let index = 0; index < 30; index++) valued[`x${index}`] = 1;
			valued.end = 400;
			return 5;
		},
	};
	const add = (token, other) => {
		const sum = token.start + token.end;
		const more = other * 2;
		return [sum, more, token.start + token.end, token.value];
	};
	log(
		"converted",
		add(valued, converted),
		add(valued, 4),
		add(new Token(1, 2, 3, 4), converted),
	);
}
class Early {
	constructor(early) {
		if (early) this.b = 1;
		this.a = 2;
		this.b = 3;
		this.c = 4;
	}
	sum() {
		return this.a * 100 + this.b * 10 + this.c;
	}
}
log("early", new Early(false).sum(), new Early(true).sum(), Object.keys(new Early(true)));
class Secret {
	#hidden;
	constructor(value) {
		this.first = value;
		this.#hidden = value * 2;
		this.second = value * 3;
	}
	sum() {
		return this.first + this.second + this.#hidden;
	}
	drop() {
		delete this.second;
		return this.first + String(this.second) + this.#hidden;
	}
	mark() {
		const before = [this.first, this["#"], this.second];
		this.first = 10;
		this["#"] = 99;
		this.second = 12;
		return [...before, this["#"], this.#hidden, Object.keys(this)];
	}
}
for (let round = 0; round < 3; round++)
	log(
		"secret",
		new Secret(round).sum(),
		new Secret(round).drop(),
		new Secret(round).mark(),
	);
const evaluated = new Token("e", "v", 1, 2);
log(
	"eval",
	evaluated.through((token) => {
		Reflect.deleteProperty(token, "end");
		Reflect.set(token, "end", { toString: () => "END" });
	}),
);
for (let round = 0; round < 200; round++) {
	const token = new Token("gc", {}, [], []);
	token.store({ round });
	if (round % 50 === 0) log(token);
}
console.log(out.join("\n"));
