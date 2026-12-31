"use strict";

const cycle = require("./cycle.cjs");

function readBeforeFinish() {
	try {
		return (0, cycle.finish)();
	} catch (error) {
		return [cycle.initial, cycle.late, error.name];
	}
}

exports.observed = readBeforeFinish();
