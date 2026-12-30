const state = require("./state.cjs");
const order = [];
module.children = new Proxy(module.children, {
	set(children, key, child, receiver) {
		if (typeof child === "object") {
			const { path } = child;
			Object.defineProperty(child, "path", {
				configurable: true,
				get() {
					order.push(`path of ${state.nameOf(child)}`);
					return path;
				},
			});
		}
		return Reflect.set(children, key, child, receiver);
	},
});
order.push(require("./watched-child.cjs"));
module.exports = order;
