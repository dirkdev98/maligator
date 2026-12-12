/* oxlint-disable no-console, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access -- Untyped JavaScript fixture that keeps the reported program's shape. It reports through stdout. */

import { check_station } from "maligator:ffi/readings";

function announce(value) {
	console.log(value);
}

export function available(id, options = {}) {
	const size = options.size ?? 28;
	const valid = check_station(id);
	const marker = id.indexOf("/");
	if (size > 32) return false;
	announce(marker < 0 ? id : { title: id.slice(0, marker), note: id.slice(marker + 1) });
	return !!valid;
}
