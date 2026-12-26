import * as path from "node:path";
import util from "node:util";
import vm from "node:vm";

const loader = { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER };
const parsingContext = (context) => ({ parsingContext: context });
/** The results of scripts that run one after another in one context, or the names of their errors. */
const inContext = (sandbox, ...scripts) => {
	const context = vm.createContext(sandbox);
	return scripts.map((script) => {
		try {
			return typeof script === "function" ? script() : vm.runInContext(script, context);
		} catch (error) {
			return error.name;
		}
	});
};
/** A property as "value flags", with a letter for each of writable, enumerable and configurable. */
const property = (object, key) => {
	const found = Object.getOwnPropertyDescriptor(object, key);
	if (found === undefined) return "absent";
	const flags = ["writable", "enumerable", "configurable"].filter((flag) => found[flag]);
	const shown =
		"value" in found
			? typeof found.value === "function"
				? "function"
				: found.value
			: "accessor";
	return `${shown} ${flags.map((flag) => flag[0]).join("")}`;
};
const readOnly = (value) => ({ value, enumerable: true, configurable: true });
const isMain = (value) => value instanceof Object;
const settle = async (load) => {
	try {
		return (await load()) === path;
	} catch (error) {
		return error.code;
	}
};
/** Runs one source without a loader, with the program's, and without one again. */
const alternate = async (load) => [
	await settle(() => load()),
	await settle(() => load(loader)),
	await settle(() => load()),
];
const IMPORT = 'import("node:path")';

const cases = {
	"Script.createCachedData produces compiled data": () => {
		try {
			return new vm.Script("42").createCachedData().length > 0;
		} catch (error) {
			return error.code;
		}
	},
	"Script accepts cachedData and reports rejection for invalid data": () => {
		try {
			return new vm.Script("42", { cachedData: new Uint8Array(8) }).cachedDataRejected;
		} catch (error) {
			return error.code;
		}
	},
	"Script produces a cache when requested": () => {
		try {
			return new vm.Script("42", { produceCachedData: true }).cachedDataProduced;
		} catch (error) {
			return error.code;
		}
	},
	"module-level run methods accept cache options": () => {
		const options = { cachedData: new Uint8Array(8) };
		const methods = [
			() => vm.runInThisContext("42", options),
			() => vm.runInContext("42", vm.createContext({}), options),
			() => vm.runInNewContext("42", {}, options),
		];
		return methods.map((run) => {
			try {
				return run();
			} catch (error) {
				return error.code;
			}
		});
	},
	"Script accepts opting out of cache production": () =>
		new vm.Script("42", { produceCachedData: false }).runInThisContext(),
	"Script validates invalid cache options": () => {
		return [{ cachedData: null }, { cachedData: "cache" }, { produceCachedData: 1 }].map(
			(options) => {
				try {
					new vm.Script("42", options);
				} catch (error) {
					return error.code;
				}
			},
		);
	},
	"Script coerces source before reading cache options": () => {
		const marker = new Error("source conversion");
		let read = false;
		try {
			new vm.Script(
				{
					toString() {
						throw marker;
					},
				},
				{
					get cachedData() {
						read = true;
						return new Uint8Array(8);
					},
				},
			);
		} catch (error) {
			return [error === marker, read];
		}
	},
	"compileFunction reads the current value of its parsing context": () => {
		const context = vm.createContext({ rate: 5 });
		const next = vm.compileFunction("return rate+1", [], parsingContext(context));
		const first = next();
		context.rate = 20;
		return [first, next()];
	},
	"compileFunction reads the current value after a script read the same name": () => {
		const context = vm.createContext({ rate: 5 });
		new vm.Script("rate").runInContext(context);
		const next = vm.compileFunction("return rate+1", [], parsingContext(context));
		const first = next();
		context.rate = 20;
		return [first, next()];
	},
	"a returned closure writes to its own context at once": () => {
		const one = vm.createContext({ rate: 1 });
		const two = vm.createContext({ rate: 100 });
		const increment = vm.runInContext("() => ++rate", one);
		const seen = [increment(), one.rate];
		vm.runInContext("rate *= 10", one);
		vm.runInContext("rate = 7", two);
		return [...seen, increment(), one.rate, two.rate];
	},
	"timers, promises and generators that run later see the live context": async () => {
		const context = vm.createContext({ setTimeout, count: 0, log: [] });
		vm.runInContext(
			`setTimeout(() => log.push(["timer", ++count]), 1);
			(async () => { await null; log.push(["async", ++count]); })();
			values = (function* () { while (true) yield count; })();`,
			context,
		);
		context.count = 10;
		const before = context.values.next().value;
		await new Promise((resolve) => setTimeout(resolve, 20));
		return [before, context.log, context.count, context.values.next().value];
	},
	"a variable that a script creates is a property of the context object": () => {
		const sandbox = {};
		return inContext(
			sandbox,
			"made = 1; this.also = 2; made + also",
			() => [property(sandbox, "made"), property(sandbox, "also")],
			() => delete sandbox.made,
			"typeof made",
		);
	},
	"a var stays off the context object until an assignment": () => {
		const sandbox = {};
		return inContext(
			sandbox,
			"var late; [typeof late, 'late' in globalThis]",
			() => property(sandbox, "late"),
			"late = 1; delete late",
			() => property(sandbox, "late"),
			"late",
			"var given = 2",
			() => property(sandbox, "given"),
		);
	},
	"a var keeps the value the context object has": () =>
		inContext({ x: 5 }, "var x; x", "var x = 6; x", "delete x"),
	"a function declaration defines a property of the context object": () => {
		const sandbox = { old: 1 };
		return inContext(
			sandbox,
			"function made() { return 1 } function old() { return 2 }",
			() => [sandbox.made(), sandbox.old(), property(sandbox, "made")],
		);
	},
	"declarations respect accessors and read-only properties": () => {
		const log = [];
		const sandbox = Object.defineProperties(
			{},
			{
				pair: {
					get: () => log.length,
					set: (value) => log.push(typeof value),
					enumerable: true,
					configurable: true,
				},
				fixed: readOnly(1),
				locked: { value: 1 },
			},
		);
		return inContext(
			sandbox,
			"var pair = 1; function pair() {}",
			() => log,
			"var fixed = 2; fixed",
			"'use strict'; var fixed = 3",
			"function fixed() {} fixed",
			"function locked() {}",
		);
	},
	"lexical declarations persist between scripts and stay off the context object": () => {
		const sandbox = {};
		const context = vm.createContext(sandbox);
		return inContext(
			context,
			"let total = 1; const step = 2; class Kept {}",
			"total += step; [total, typeof Kept, 'total' in globalThis]",
			() => vm.compileFunction("return ++total", [], parsingContext(context))(),
			"let total = 5",
			"var step",
			() => Object.keys(sandbox),
		);
	},
	"a lexical declaration hides the property of the same name": () => {
		const sandbox = { x: 5 };
		return inContext(
			sandbox,
			"let x = 1; [x, globalThis.x]",
			() => (sandbox.x = 7),
			"[x, globalThis.x]",
		);
	},
	"a lexical declaration conflicts with a non-configurable property": () =>
		inContext(
			Object.defineProperty({}, "x", { value: 1 }),
			"let x = 2",
			"var y; 0",
			"let y = 2",
		),
	"a deletion works from both sides": () => {
		const sandbox = { x: 1, y: 2 };
		return inContext(
			sandbox,
			"[delete x, typeof x]",
			() => Object.keys(sandbox),
			() => delete sandbox.y,
			"typeof y",
			"delete Math; typeof Math",
		);
	},
	"a non-configurable property cannot be deleted": () =>
		inContext(
			Object.defineProperty({}, "x", { value: 1 }),
			"delete x",
			"'use strict'; delete globalThis.x",
			"x",
		),
	"accessors run for each access with the context object as receiver": () => {
		let reads = 0;
		const sandbox = {
			get x() {
				return [++reads, this === sandbox];
			},
			set x(value) {
				sandbox.stored = [value, this === sandbox];
			},
		};
		return inContext(sandbox, "x", "x", "x = 9; stored", "globalThis.x = 10; stored");
	},
	"a variable whose getter throws reads as missing": () =>
		inContext(
			{
				get x() {
					throw new RangeError("getter");
				},
			},
			"x",
			"typeof x",
		),
	"a script sees what a setter throws": () =>
		inContext(
			{
				set x(value) {
					throw new RangeError("setter");
				},
			},
			"x = 1",
		),
	"a non-enumerable property is readable but not listed": () =>
		inContext(
			Object.defineProperty({ shown: 1 }, "hidden", { value: 2, writable: true }),
			"[hidden, 'hidden' in globalThis, Object.keys(globalThis)]",
			"hidden = 3; hidden",
		),
	"only strict code reports a write to a read-only property": () =>
		inContext(
			Object.defineProperty({}, "x", readOnly(1)),
			"x = 2; x",
			"'use strict'; x = 2",
			"'use strict'; globalThis.x = 2",
		),
	"strict code assigns to properties but creates none": () => {
		const sandbox = Object.create(
			{ inherited: 1 },
			{ own: { value: 1, writable: true } },
		);
		return inContext(
			sandbox,
			"'use strict'; own = 2; own",
			"'use strict'; missing = 2",
			"'use strict'; inherited = 2",
			() => [Object.hasOwn(sandbox, "missing"), Object.hasOwn(sandbox, "inherited")],
		);
	},
	"the prototype chain of the context object answers reads but not `in`": () => {
		const base = {
			x: 1,
			get y() {
				return this.own;
			},
		};
		const sandbox = Object.assign(Object.create(base), { own: 3 });
		return inContext(
			sandbox,
			"[x, y, typeof x, 'x' in globalThis, 'own' in globalThis]",
			"x = 2; x",
			() => [base.x, Object.hasOwn(sandbox, "x")],
		);
	},
	"listings of globalThis show the properties of the context object": () =>
		inContext(
			{ a: 1, 0: "zero" },
			"b = 2; Object.keys(globalThis)",
			"const keys = []; for (const key in globalThis) keys.push(key); keys",
			"Object.keys({ ...globalThis })",
			"JSON.stringify(globalThis)",
			"['a', 'b', 'Array'].map((key) => Object.getOwnPropertyNames(globalThis).includes(key))",
		),
	"built-ins of the context's realm stay off the context object": () => {
		const sandbox = {};
		const [own, tag, inner] = inContext(
			sandbox,
			"Object.hasOwn(globalThis, 'Array')",
			"typeof Math.max + typeof JSON.parse + typeof eval",
			"Array",
		);
		return [own, tag, inner !== Array, Reflect.ownKeys(sandbox)];
	},
	"a property of the context object shadows a built-in while it exists": () => {
		const sandbox = {};
		const [read] = inContext(
			sandbox,
			"() => [Math.max(1, 2), Number('3'), Array.isArray([])]",
		);
		const seen = [read()];
		Object.assign(sandbox, {
			Math: { max: () => "max" },
			Number: () => "number",
			Array: { isArray: () => "array" },
		});
		seen.push(read());
		delete sandbox.Math;
		delete sandbox.Number;
		delete sandbox.Array;
		return [...seen, read()];
	},
	"assigning to a built-in replaces it in one context": () => {
		const sandbox = {};
		return [
			...inContext(sandbox, "Math = 5; Math", () => sandbox.Math),
			...inContext({}, "typeof Math"),
			typeof Math,
		];
	},
	"the console of a context prints nothing until the context object has one": () => {
		const lines = [];
		const context = vm.createContext({});
		const log = vm.runInContext("(text) => console.log(text)", context);
		const saved = vm.runInContext("console.log", context);
		log("before");
		context.console = { log: (text) => lines.push(text) };
		log("during");
		saved("saved");
		delete context.console;
		log("after");
		return lines;
	},
	"globalThis is one object besides the context object": () => {
		const sandbox = {};
		const [global, ...same] = inContext(
			sandbox,
			"globalThis",
			"this === globalThis && globalThis.globalThis === this",
			"(function () { return this })() === globalThis",
			"new Map([[globalThis, 'found']]).get(this)",
		);
		global.outside = 1;
		return [global !== sandbox, sandbox.outside, vm.isContext(global), ...same];
	},
	"a context object that names itself reads as globalThis": () => {
		const sandbox = {};
		sandbox.self = sandbox;
		return inContext(sandbox, "self === globalThis", "self.x = 1; x", () => sandbox.x);
	},
	"definitions through globalThis reach the context object": () => {
		const sandbox = {};
		return inContext(
			sandbox,
			"Object.defineProperty(globalThis, 'x', { value: 1 }).x",
			() => property(sandbox, "x"),
			"Reflect.defineProperty(globalThis, 'x', { value: 2 })",
			"Object.defineProperty(globalThis, 'y', { get: () => x, set: (value) => (z = value) }).y",
			() => (sandbox.y = 5),
			"z",
		);
	},
	"a symbol property is shared once the context object has it": () => {
		const key = Symbol("key");
		const sandbox = { key, [key]: 1 };
		return inContext(
			sandbox,
			"globalThis[key]++; globalThis[key]",
			() => sandbox[key],
			"globalThis[Symbol.for('vm.fresh')] = 3; globalThis[Symbol.for('vm.fresh')]",
			() => Symbol.for("vm.fresh") in sandbox,
		);
	},
	"scripts still create variables over a frozen context object": () => {
		const sandbox = Object.freeze({ x: 1 });
		return inContext(
			sandbox,
			"x = 2; x",
			"'use strict'; x = 2",
			"made = 1; var declared = 2; function f() { return 3 } [made, declared, f()]",
			"'use strict'; missing = 1",
			() => Object.keys(sandbox),
		);
	},
	"a proxy as context object answers for its target": () => {
		const target = { x: 1 };
		return inContext(
			new Proxy(target, {}),
			"[x, typeof missing, 'x' in globalThis, typeof Array]",
			"x = 2; made = 3; Object.keys(globalThis)",
			"missing",
			"delete x",
			() => target,
		);
	},
	"a proxy with a get trap has every name": () =>
		inContext(
			new Proxy({}, { get: (target, key) => `got ${String(key)}` }),
			"anything + Array",
		),
	"the global object of a context cannot be frozen": () =>
		inContext(
			{ x: 1 },
			"Object.freeze(globalThis)",
			"Reflect.preventExtensions(globalThis)",
			"x = 2; [x, Object.isExtensible(globalThis)]",
		),
	"an object that inherits from globalThis gets its own properties": () => {
		const sandbox = { x: 1 };
		return inContext(
			sandbox,
			"const heir = Object.create(globalThis); heir.x += 5; heir.y = 2; [heir.x, x, typeof y]",
			"Object.keys(heir)",
			() => Object.keys(sandbox),
		);
	},
	"eval and Function inside a context share its variables": () => {
		const sandbox = { x: 1 };
		return inContext(
			sandbox,
			"eval('var y = x + 1'); (0, eval)('z = y + 1'); Function('return x + y + z')()",
			() => [sandbox.y, sandbox.z],
			"delete y",
		);
	},
	"a syntax error belongs to the realm that compiles the source": () => {
		const context = vm.createContext({});
		return [
			() => vm.runInContext("let = ;", context),
			() => vm.runInNewContext("let = ;"),
			() => vm.compileFunction("let = ;", [], parsingContext(context)),
			() => new vm.Script("let = ;"),
			() => vm.runInThisContext("let = ;"),
		].map((compile) => {
			try {
				return compile();
			} catch (error) {
				return [error.name, isMain(error)];
			}
		});
	},
	"a function cannot become a context": () => {
		try {
			return vm.isContext(vm.createContext(() => {}));
		} catch (error) {
			return error.code;
		}
	},
	"a module namespace shows its exports inside a context": () =>
		inContext({ path }, "[path.basename('/a/b'), Object.keys(path).includes('join')]"),
	"inspection shows the global object of a context as an ordinary object": () => {
		const [global] = inContext({ a: 1 }, "globalThis");
		return [
			util.inspect(global),
			util.types.isProxy(global),
			util.isDeepStrictEqual(global, { a: 1 }),
		];
	},

	"new Script gives runInThisContext the loader it was compiled with": () =>
		alternate((options) => new vm.Script(IMPORT, options).runInThisContext()),
	"new Script gives runInContext the loader it was compiled with": () => {
		const context = vm.createContext({});
		return alternate((options) => new vm.Script(IMPORT, options).runInContext(context));
	},
	"createScript gives runInNewContext the loader it was compiled with": () =>
		alternate((options) => vm.createScript(IMPORT, options).runInNewContext()),
	"runInContext takes a loader": () => {
		const context = vm.createContext({});
		return alternate((options) => vm.runInContext(IMPORT, context, options));
	},
	"runInNewContext takes a loader": () =>
		alternate((options) => vm.runInNewContext(IMPORT, {}, options)),
	"runInThisContext takes a loader": () =>
		alternate((options) => vm.runInThisContext(IMPORT, options)),
	"compileFunction takes a loader": () =>
		alternate((options) => vm.compileFunction(`return ${IMPORT}`, [], options)()),
	"compileFunction takes a loader for its parsing context": () => {
		const context = vm.createContext({});
		return alternate((options) =>
			vm.compileFunction(`return ${IMPORT}`, [], {
				...options,
				...parsingContext(context),
			})(),
		);
	},
	"one Script keeps its loader in every realm": async () => {
		const script = new vm.Script(IMPORT, loader);
		return [
			await settle(() => script.runInNewContext()),
			await settle(() => script.runInThisContext()),
			await settle(() => script.runInNewContext()),
		];
	},
	"the options of a run give a Script no loader": () =>
		settle(() => new vm.Script(IMPORT).runInContext(vm.createContext({}), loader)),
	"a loader reaches later calls and nested code of its script only": async () => {
		const context = vm.createContext({});
		// Node reuses compiled eval code of an equal text together with its first loader.
		const define = (name, options) => {
			const text = `${IMPORT} // ${name}`;
			vm.runInContext(
				`${name} = [() => ${IMPORT}, () => eval('${text}'), Function('return ${text}')]`,
				context,
				options,
			);
			return Promise.all(context[name].map(settle));
		};
		return [await define("loading", loader), await define("plain")];
	},
	"an import promise belongs to the context and its rejection to the program":
		async () => {
			const promise = vm.runInNewContext(IMPORT);
			const loaded = vm.runInNewContext(
				`${IMPORT}.then((path) => path.basename("/a/b"))`,
				{},
				loader,
			);
			return [
				isMain(promise),
				await promise.catch((error) => [error.name, isMain(error)]),
				await loaded,
			];
		},
	"importModuleDynamically rejects a value that is no loader": () =>
		[1, "main", null, Symbol("vm_dynamic_import_main_context_default")].map((value) => {
			try {
				return new vm.Script("1", { importModuleDynamically: value });
			} catch (error) {
				return error.code;
			}
		}),
	"an importModuleDynamically callback rejects the import instead of loading for it":
		async () => {
			let called = false;
			const importModuleDynamically = () => {
				called = true;
				return path;
			};
			const promise = vm.runInNewContext(IMPORT, {}, { importModuleDynamically });
			return [await promise.catch((error) => error.name), called];
		},
	"call sites share a script ID across functions from the same dynamic script": () => {
		const compile = (offset) =>
			vm.runInThisContext(`(function outer(collect) {
				return (function inner() { return collect(${2 + offset}); })();
			})`);
		const first = compile(0)(util.getCallSites);
		const second = compile(1)(util.getCallSites);
		return [
			first.slice(0, 2).map((site) => site.functionName),
			first[0].scriptId === first[1].scriptId,
			first[0].scriptId !== second[0].scriptId,
		];
	},
	"createContext refuses DONT_CONTEXTIFY": () => {
		try {
			return typeof vm.createContext(vm.constants.DONT_CONTEXTIFY);
		} catch (error) {
			return error.code;
		}
	},
};

for (const [name, run] of Object.entries(cases)) {
	let result;
	try {
		result = JSON.stringify(await run());
	} catch (error) {
		result = `threw ${error}`;
	}
	console.log(`${name}\t${result}`);
}
