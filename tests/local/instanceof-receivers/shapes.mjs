export function imported(name) {
	return typeof Intl[name];
}
Object.defineProperty(imported, Symbol.hasInstance, {
	value() {
		console.log("hook", this("DisplayNames"));
		return true;
	},
});
