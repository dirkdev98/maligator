class Limit {
	constructor(text, unit) {
		if (unit !== null) this.size = parse(text, unit);
		else this.size = null;
	}
	read() {
		return this.size;
	}
}

function parse(text, unit) {
	return text + String(unit);
}

export function isValid(text) {
	try {
		new Limit(text, undefined);
		return true;
	} catch {
		return false;
	}
}

const badLimit = {
	[Symbol.toPrimitive]() {
		throw new RangeError();
	},
};
console.log(isValid("5"), isValid(badLimit), new Limit("6", "kb").read());
