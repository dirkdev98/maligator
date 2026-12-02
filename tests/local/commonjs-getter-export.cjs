function helper() {
	return "helper";
}
Object.defineProperty(exports, "read", {
	enumerable: true,
	get() {
		return helper;
	},
});
