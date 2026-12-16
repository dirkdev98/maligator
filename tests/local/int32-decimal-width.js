function stringWidth(x) {
	return String(x | 0).length;
}

function templateWidth(x) {
	return `${x | 0}`.length;
}

function concatWidth(x) {
	return ("" + (x | 0)).length;
}

const scenario = process.env.MAL_TEST_DECIMAL_WIDTH;
if (scenario === "patched") {
	globalThis.String = (n) => ({ length: 42 + n });
	console.log(stringWidth(-7));
} else {
	for (const n of [0, -0, -1, 9, 10, -99, -100, 2147483647, -2147483648, 4294967297]) {
		console.log(stringWidth(n), templateWidth(n), concatWidth(n));
	}
}
