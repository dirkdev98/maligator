"use strict";

const source = require("./forwarding-source.cjs");

function forwarded(source) {
	const target = {};
	for (const name of Object.keys(source))
		Object.defineProperty(target, name, { get: () => source[name], enumerable: true });
	return target;
}

module.exports = forwarded(source);
