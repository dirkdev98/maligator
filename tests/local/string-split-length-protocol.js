function fields(value) {
	return value.split(",").length;
}

function repeatedFields(value) {
	const fields = value.split(",");
	return fields.length + fields.length;
}

const scenario = process.env.MAL_TEST_SPLIT_LENGTH;
switch (scenario) {
	case "string-prototype":
	case "object-prototype": {
		const prototype =
			scenario === "string-prototype" ? String.prototype : Object.prototype;
		let calls = 0;
		Object.defineProperty(prototype, Symbol.split, {
			configurable: true,
			get() {
				calls++;
				return () => ({ length: 42 });
			},
		});
		const primitiveLength = fields("a,b,");
		const repeatedLength = repeatedFields("a,b,");
		const boxedLength = "a,b,".split(Object(",")).length;
		delete prototype[Symbol.split];
		console.log(primitiveLength, repeatedLength, boxedLength, calls);
		break;
	}
}
