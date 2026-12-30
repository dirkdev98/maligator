import * as main from "./main.mjs";

/** Runs before the module that imports this one. */
export const seen = [() => main.late, () => main.hoisted(), () => main.late.length].map(
	(read) => {
		try {
			return read();
		} catch (error) {
			return `${error.name}: ${error.message}`;
		}
	},
);
