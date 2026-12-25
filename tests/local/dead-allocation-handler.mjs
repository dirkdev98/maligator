const kept = [undefined];
function forwardedProperty(value, fail) {
	try {
		if (fail) __mal_fail_next_cell_allocation();
		// A record that nothing keeps needs no cell, so its allocation could not fail.
		const record = { field: value };
		kept[0] = record;
		return record.field;
	} catch (error) {
		return error;
	}
}
function discardedRecord(name, value) {
	try {
		__mal_fail_next_cell_allocation();
		({ [name]: value });
		return false;
	} catch (error) {
		return error;
	}
}
const first = forwardedProperty(42, true);
console.log(first instanceof Error, first.message);
console.log(forwardedProperty(42, false), kept[0].field);
const second = discardedRecord("field", 42);
console.log(second === first, second.message);
