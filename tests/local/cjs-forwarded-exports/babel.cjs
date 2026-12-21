var source = require("./properties.cjs");
Object.keys(source).forEach(function (key) {
	if (key === "default" || key === "__esModule") return;
	exports[key] = source[key];
});
