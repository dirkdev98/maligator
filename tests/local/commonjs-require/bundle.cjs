// The factories of a bundle get the bundle's own loader. A file that has the name of a
// module in the bundle isn't part of the program, and this one doesn't even parse.
module.exports = (function (modules) {
	const outer = typeof require === "function" && require;
	const load = (id) => {
		if (modules[id] === undefined) return outer(id);
		const module = { exports: {} };
		modules[id](load, module, module.exports);
		return module.exports;
	};
	return load("entry").names;
})({
	entry: function (require, module, exports) {
		exports.names = [require("./unparsable.cjs"), typeof require("path").join];
	},
	"./unparsable.cjs": function (require, module, exports) {
		module.exports = "from the bundle";
	},
});
