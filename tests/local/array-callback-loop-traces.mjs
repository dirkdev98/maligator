// Which functions and lines a stack trace names around callbacks written at the call. The
// frames of the array methods themselves are left out, since only some engines have them.
function trace(run, ...values) {
	try {
		run(...values);
		console.log(run.name, "completes");
	} catch (error) {
		const frames = [];
		for (const line of error.stack.split("\n")) {
			// An unnamed function is a bare location in some engines and `<anonymous>` in others.
			const frame = /^\s+at (?:(\S+) )?\(?file:.*\/([^/]+?)\)?$/.exec(line);
			if (frame === null) continue;
			const [, name = "<anonymous>", place] = frame;
			if (name === "trace") break;
			frames.push(`${name} ${place}`);
		}
		const reason =
			error.name === "Error" ? `${error.name}: ${error.message}` : error.name;
		console.log([`${run.name}: ${reason}`, ...frames].join("\n\t"));
	}
}

function inCallback(list) {
	return list.map((item) => {
		return item.missing.name;
	});
}
function inNamedCallback(list) {
	list.forEach(function check(item) {
		if (item > 1) throw new Error("too large");
	});
}
function aroundCallbacks(list, before, after) {
	before.name;
	const found = list.some((item) => item.name === "none");
	after.name;
	return found;
}
function afterTwo(list, last) {
	const kept = list.filter((item) => item !== 1);
	const total = list.reduce((sum, item) => sum + item, 0);
	return last.name + kept + total;
}
function calledByCallback(list) {
	const fail = (item) => {
		throw new Error(`called with ${item}`);
	};
	list.forEach((item) => {
		fail(item);
	});
}
function notCallable(list) {
	list.forEach((item) => {
		item.missing();
	});
}
function insideCallback(rows) {
	return rows.map((row) => row.some((cell) => cell.missing.name));
}

for (const list of [[1, 2], new Proxy([1, 2], {})]) {
	trace(inCallback, list);
	trace(inNamedCallback, list);
	trace(aroundCallbacks, list, null, 1);
	trace(aroundCallbacks, list, 1, null);
	trace(aroundCallbacks, list, 1, 1);
	trace(afterTwo, list, null);
	trace(calledByCallback, list);
	trace(notCallable, list);
	trace(insideCallback, [list]);
}
