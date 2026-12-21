function snapshot(first = "default") {
	first += "!";
	return [first, arguments[0], arguments[3], arguments.length];
}

function countOnly(first = 0) {
	return arguments.length + first;
}

function readAcrossCall(callback = () => {}) {
	callback();
	return arguments[1];
}

function missingIndex(first = 0) {
	return [arguments[3], arguments.length, arguments[0], first];
}

function mapped(first) {
	first += "!";
	const changed = arguments[0];
	arguments[0] = "written";
	return [changed, () => first, arguments];
}

switch (process.env.ARGUMENTS_READ_CASE) {
	case "fixed indexes and length read the original invocation":
		console.log(JSON.stringify(snapshot(undefined, 2, 3, 4, 5)));
		break;
	case "length-only reads include zero arguments":
		console.log(JSON.stringify([countOnly(), countOnly(3, 0)]));
		break;
	case "argument values survive a reentrant call":
		console.log(
			JSON.stringify(
				readAcrossCall(
					() => {
						for (let index = 0; index < 32; index++) JSON.parse('{"temporary":[]}');
					},
					{ kept: ["value"] },
				),
			),
		);
		break;
	case "a missing index can expose and mutate the arguments receiver": {
		const full = missingIndex("full", 2, 3, 4);
		let receiver;
		Object.defineProperty(Object.prototype, "3", {
			configurable: true,
			get() {
				receiver = this;
				this.length = 5;
				this[0] = "changed";
				return 17;
			},
		});
		let partial;
		try {
			partial = missingIndex("short");
		} finally {
			delete Object.prototype[3];
		}
		console.log(JSON.stringify([full, partial, receiver[0], receiver.length]));
		break;
	}
	case "an escaping mapped object aliases until the index is deleted": {
		const [changed, readParameter, object] = mapped("first");
		const initial = readParameter();
		object[0] = "escaped write";
		const aliased = readParameter();
		delete object[0];
		object[0] = "independent";
		console.log(JSON.stringify([changed, initial, aliased, readParameter(), object[0]]));
		break;
	}
	default:
		throw new Error("Unrecognized fixture scenario");
}
