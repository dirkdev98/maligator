function __exportStar(source, target) {
	for (const key of Object.keys(source)) {
		if (key !== "default" && !Object.hasOwn(target, key)) target[key] = source[key];
	}
}

exports.late = "early";
__exportStar(require("./cycle.cjs"), exports);
const computed = "undetected";
exports[computed] = "present";
exports.late = "late";
