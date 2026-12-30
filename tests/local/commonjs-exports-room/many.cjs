"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.lexer = exports.parser = exports.printer = void 0;
exports.visit = visit;
exports.LIMIT = 100;
exports.names = ["a", "b"];
Object.defineProperty(exports, "current", {
	enumerable: true,
	get: function () {
		return state.current;
	},
});
const state = { current: "before" };
function visit() {}
class Lexer {}
exports.lexer = Lexer;
exports.parser = class Parser {};
exports.printer = () => {};
exports.version = "1.2.3";
exports.isReady = true;
exports.missing = null;
exports.offset = -0.5;
exports.walk = (node) => node;
exports.default = exports.walk;
state.current = "after";
