"use strict";

Object.defineProperty(exports, "__esModule", { value: true });
exports.Kind = void 0;
exports.value = 7;
exports.label = "table";
exports.mutable = 2;

function invoke(value) {
	return value + 2;
}

exports.invoke = invoke;
exports.method = function () {
	return this.label;
};
exports.changeMutable = function () {
	exports.mutable = 6;
};

var Kind;
(function (Kind) {
	Kind[(Kind["Ready"] = 4)] = "Ready";
	Kind[(Kind["Waiting"] = 9)] = "Waiting";
})(Kind || (exports.Kind = Kind = {}));
