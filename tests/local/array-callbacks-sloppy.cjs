// Callbacks outside strict mode, which have to find an object as their receiver.
exports.notesReceiver = (note, result) =>
	function () {
		note(typeof this, this === globalThis);
		return result;
	};
exports.sorted = (values) =>
	values.toSorted(function sort_sloppy(left, right) {
		return left - right;
	});
exports.visit = function map_sloppy() {
	return typeof this;
};
