// `instanceof` calls the constructor's own `Symbol.hasInstance` with the constructor as `this`.
// Every hook here does something with it that the rest of the program doesn't show.
import { imported } from "./shapes.mjs";

function declared(name) {
	return typeof Intl[name];
}
Object.defineProperty(declared, Symbol.hasInstance, {
	value() {
		console.log("hook", this("PluralRules"));
		return true;
	},
});

const cases = {
	closureCalled() {
		const pick = (name) => typeof Intl[name];
		Object.defineProperty(pick, Symbol.hasInstance, {
			value() {
				console.log("hook", this("NumberFormat"));
				return true;
			},
		});
		console.log(pick("Collator"), 1 instanceof pick);
	},
	declarationCalled() {
		console.log(declared("ListFormat"), 1 instanceof declared);
	},
	importCalled() {
		console.log(imported("Segmenter"), 1 instanceof imported);
	},
	globalObjectRead() {
		globalThis[Symbol.hasInstance] = function () {
			return typeof this.structuredClone === "function";
		};
		console.log(1 instanceof globalThis);
	},
};

const selected = process.env.MAL_INSTANCEOF_CASE;
for (const [name, run] of Object.entries(cases))
	if (selected === undefined || selected === name) run();
