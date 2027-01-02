function typeScript(first) {
	var rest = [];
	for (var i = 1; i < arguments.length; i++) rest[i - 1] = arguments[i];
	return rest;
}

function babel() {
	for (
		var length = arguments.length, rest = new Array(length > 2 ? length - 2 : 0), i = 2;
		i < length;
		i++
	)
		rest[i - 2] = arguments[i];
	return rest;
}

function dense() {
	var length = arguments.length;
	var rest = Array(length);
	for (let i = 0; i !== length; ++i) rest[i] = arguments[i];
	return rest;
}

function readBounds() {
	var rest = [];
	var length = arguments.length;
	for (var i = 2; i < length; i++) rest[i - 2] = arguments[i];
	return [i, length, rest];
}

function changedBefore() {
	delete arguments[1];
	arguments[2] = "changed";
	var rest = [];
	for (var i = 1; i < arguments.length; i++) rest[i - 1] = arguments[i];
	return [rest, Object.hasOwn(rest, 0), rest.length];
}

function changedDuring() {
	var rest = [];
	for (var i = 0; i < arguments.length; i++) {
		if (i === 0) arguments[1] = "changed in the loop";
		rest[i] = arguments[i];
	}
	return rest;
}

function changedAfter() {
	var rest = [];
	for (var i = 0; i < arguments.length; i++) rest[i] = arguments[i];
	arguments[0] = "assigned after";
	return [rest, arguments[0]];
}

function mapped(first) {
	first = "written formal";
	var rest = [];
	for (var i = 0; i < arguments.length; i++) rest[i] = arguments[i];
	return rest;
}

function padded() {
	var length = arguments.length;
	var rest = new Array(length + 1);
	for (var i = 0; i < length; i++) rest[i] = arguments[i];
	return [rest, Object.hasOwn(rest, length)];
}

function publish(rest) {
	rest[3] = "extra";
}

function published() {
	var rest = [];
	publish(rest);
	for (var i = 0; i < arguments.length; i++) rest[i] = arguments[i];
	return rest;
}

switch (process.env.REST_LOOP_CASE) {
	case "bounds":
		console.log(JSON.stringify([readBounds(), readBounds("a", "b", "c")]));
		break;
	case "before":
		console.log(JSON.stringify(changedBefore(1, 2, 3)));
		break;
	case "during":
		console.log(JSON.stringify(changedDuring(1, 2)));
		break;
	case "after":
		console.log(JSON.stringify(changedAfter(1, 2)));
		break;
	case "mapped":
		console.log(JSON.stringify([mapped("before"), mapped()]));
		break;
	case "holes":
		console.log(JSON.stringify(padded("value")));
		break;
	case "published":
		console.log(JSON.stringify(published("before")));
		break;
	case "mutable": {
		const originalArray = Array;
		let calls = 0;
		Object.defineProperty(Array.prototype, "0", {
			configurable: true,
			set() {
				calls++;
			},
		});
		let withSetter;
		try {
			withSetter = typeScript(null, "setter input");
		} finally {
			delete Array.prototype[0];
		}
		let withReplacement;
		try {
			globalThis.Array = (length) => ({ length, replacement: true });
			withReplacement = dense("first", "second");
		} finally {
			globalThis.Array = originalArray;
		}
		console.log(JSON.stringify([calls, withSetter, withReplacement]));
		break;
	}
	case undefined: {
		let seen = 0;
		for (let turn = 0; turn < 48; turn++) {
			const object = { turn: [turn] };
			const typed = Object.freeze(typeScript(null, object, undefined));
			const allocated = babel(0, 0, object);
			const sized = dense(object);
			if (
				Object.isFrozen(typed) &&
				Object.hasOwn(typed, 1) &&
				typed.length === 2 &&
				typed[0] === object &&
				allocated[0] === object &&
				sized[0].turn[0] === turn
			)
				seen++;
		}
		console.log(JSON.stringify([seen, typeScript(), babel(0), dense()]));
		break;
	}
	default:
		throw new Error("Unrecognized rest loop scenario");
}
