const first = require("./cycle-first.cjs");
module.exports = {
	seen: Object.keys(first),
	self: require("./cycle-second.cjs") === exports,
};
