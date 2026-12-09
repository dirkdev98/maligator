const required = require("./required-module.js");

module.exports = {
	thisIsExports: this === module.exports,
	sloppy: (function () {
		return this !== undefined;
	})(),
	required,
};
