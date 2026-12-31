import * as main from "./main.mjs";

const late = (from) => from.late;

/** Runs before the module that imports this one. */
export const seen = [
	() => main.late,
	() => main.hoisted(),
	() => main.late.length,
	() => late(main),
	() => late(main),
].map((read) => {
	try {
		return read();
	} catch (error) {
		return `${error.name}: ${error.message}`;
	}
});
