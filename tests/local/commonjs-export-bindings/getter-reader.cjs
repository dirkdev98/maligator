"use strict";

function call(step) {
	const kit = require("./getter-bridge.cjs");
	return (0, kit.invoke)(step);
}

function rate() {
	const kit = require("./getter-bridge.cjs");
	return kit.rate.amount;
}

exports.call = call;
exports.rate = rate;
