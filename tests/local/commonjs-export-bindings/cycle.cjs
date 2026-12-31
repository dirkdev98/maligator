"use strict";

exports.initial = 3;
exports.observed = require("./cycle-reader.cjs").observed;
exports.late = 12;
exports.finish = function () {
	return 17;
};
