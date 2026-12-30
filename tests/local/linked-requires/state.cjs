const path = require("node:path");
exports.nameOf = (child) => path.basename(child.id);
exports.print = (...values) => console.log(JSON.stringify(values));
exports.codeOf = (load) => {
	try {
		return load();
	} catch (error) {
		return error.code;
	}
};
exports.loads = 0;
