/* oxlint-disable no-unused-vars, typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-return -- Untyped JavaScript fixture that keeps the reported program's shape. Its unused imports are part of that shape. */

import {
	station_error,
	update_station,
	select_station,
	clear_station,
} from "maligator:ffi/readings";
import { available } from "./controls.mjs";
import { Journal } from "./journal.mjs";
import { pickEnd } from "./ranges.mjs";

export function checked(result) {
	if (result < 0) throw new Error(station_error() ?? "Station failed");
	return result;
}

export function scope(callback) {
	callback();
}

// The program never creates `changeStation`, so production builds prune the
// `update_station` wrapper, but its body still creates and calls a closure. The
// otherwise unused imports keep this shape intact through optimization.
export function changeStation(id, label, bytes) {
	const changed = update_station(id, label, bytes) !== 0;
	if (id) {
		scope(() => {
			select_station(id);
			if (available("station", { size: 24 })) {
				clear_station(3);
			}
		});
	}
	return changed;
}
