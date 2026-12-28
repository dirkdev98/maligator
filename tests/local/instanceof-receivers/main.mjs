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

const HOOKED = {
	value: 1,
	[Symbol.hasInstance]() {
		this.value++;
		return true;
	},
};

let kept;
class Counter {
	static count = 0;
	static label() {
		return "own";
	}
	static [Symbol.hasInstance](value) {
		this.count++;
		this.label = () => "changed";
		this.prototype.name = () => "changed";
		kept = this;
		return value === 1;
	}
	name() {
		return "own";
	}
}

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
	constantChanged() {
		console.log(1 instanceof HOOKED, HOOKED.value);
		console.log(1 instanceof HOOKED, HOOKED.value);
	},
	classChanged() {
		const made = new Counter();
		console.log(made.name(), Counter.label(), Counter.count);
		console.log(1 instanceof Counter, 2 instanceof Counter);
		console.log(made.name(), Counter.label(), Counter.count, kept === Counter);
	},
	fieldOfLocalClassChanged() {
		class Local {
			static state = { count: 0 };
			static [Symbol.hasInstance](value) {
				this.state.count += value;
				return true;
			}
		}
		const { state } = Local;
		const before = state.count;
		console.log(before, 3 instanceof Local, state.count);
	},
	localObjectChangedByInheritedHook() {
		const type = {
			hits: 0,
			__proto__: {
				[Symbol.hasInstance](value) {
					this.hits += value;
					return true;
				},
			},
		};
		console.log(2 instanceof type, type.hits);
	},
};

const selected = process.env.MAL_INSTANCEOF_CASE;
for (const [name, run] of Object.entries(cases))
	if (selected === undefined || selected === name) run();
