function increase(box) {
	return box.value++;
}

function decrease(box) {
	return --box.value;
}

function observe(value, change) {
	const box = { value };
	const returned = change(box);
	return [
		String(returned),
		String(box.value),
		Object.is(returned, -0),
		Object.is(box.value, -0),
	];
}

function codeUnit(text, position) {
	return text.charCodeAt(position);
}

function errorName(run) {
	try {
		run();
		return "no error";
	} catch (error) {
		return error.name;
	}
}

const result = {
	"preserves the postfix value and signed zero across updates": [
		9,
		-0,
		0.25,
		NaN,
		Infinity,
	].map((value) => observe(value, increase)),
	"updates across both int32 boundaries": [
		observe(2147483647, increase),
		observe(-2147483648, decrease),
	],
	"coerces an update operand once and keeps BigInt arithmetic": (() => {
		const events = [];
		let current = {
			valueOf() {
				events.push("coerce");
				return 5n;
			},
		};
		const value = increase({
			get value() {
				events.push("get");
				return current;
			},
			set value(next) {
				events.push(typeof next);
				current = next;
			},
		});
		return [events, String(value), String(current)];
	})(),
	"does not store when update coercion throws": (() => {
		let stores = 0;
		const error = errorName(() =>
			increase({
				get value() {
					return Symbol("value");
				},
				set value(_) {
					stores++;
				},
			}),
		);
		return [error, stores];
	})(),
	"reads Latin-1 and UTF-16 code units and handles out-of-range positions": [
		codeUnit("café", 3),
		codeUnit("a😀", 1.8),
		codeUnit("a😀", 2),
		codeUnit("abc", -0.5),
		codeUnit("abc", NaN),
		Number.isNaN(codeUnit("abc", Infinity)),
		Number.isNaN(codeUnit("abc", 3)),
	],
	"runs receiver and position coercion in order on the fallback": (() => {
		const events = [];
		const receiver = {
			charCodeAt: String.prototype.charCodeAt,
			toString() {
				events.push("receiver");
				return "abcd";
			},
		};
		const value = codeUnit(receiver, {
			valueOf() {
				events.push("position");
				if (typeof globalThis.gc === "function") globalThis.gc();
				return 2;
			},
		});
		return [events, value];
	})(),
	"calls the method resolved before arguments replace it": (() => {
		const original = String.prototype.charCodeAt;
		try {
			const first = "AB".charCodeAt(
				(() => {
					String.prototype.charCodeAt = function (index) {
						return [String(this), index];
					};
					return 1;
				})(),
			);
			return [first, codeUnit("AB", 0)];
		} finally {
			String.prototype.charCodeAt = original;
		}
	})(),
	"propagates a replacement method throw": errorName(() =>
		codeUnit(
			{
				charCodeAt() {
					throw new RangeError("method");
				},
			},
			0,
		),
	),
	"reads a code unit from a long string slice": codeUnit(
		("é".repeat(200) + "Ω".repeat(200)).slice(175, 225),
		45,
	),
};
console.log(JSON.stringify(result));
