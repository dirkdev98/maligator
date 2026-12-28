import { createContext, runInContext, runInThisContext, Script } from "node:vm";
import type { Context } from "node:vm";
import { analyzeLoweredModule } from "../../src/compiler/analyzed-module.ts";
import { lowerModule } from "../../src/compiler/frontend/module.ts";
import { analyzeOptions } from "../../tests/compiler/lowering-testing.ts";
import {
	BrokenClaim,
	codeOf,
	evaluated,
	evaluateFile,
	lateFailures,
	Unsupported,
} from "../../tests/compiler/ssa-evaluation.ts";
import { markIn, withoutExports } from "./syntax-running.ts";
import type { RunningGoal } from "./syntax-running.ts";

type Helper = (value: unknown) => unknown;
type Run = (t: Helper, c: Helper, k: Helper) => unknown;

/** How many values a program may record, and how many functions it may call, before it has to end. */
const FUEL = 400;
const CALLS = 300;
const MOST_NESTED = 12;
/** For a program that a reduction took the end of a loop from. */
const TIMEOUT_MS = 300;

/** What is done with a generator that a call gives. */
const STEPS = [
	["next", "next", "next"],
	["next", "throw", "next"],
	["next", "return", "next"],
	["return", "next"],
	["next", "next", "return", "next"],
] as const;
/**
 * The jobs of a promise run in the realm of the functions that it gets. What records a value throws
 * when the program goes on for too long, which has to end here.
 */
const WATCH = `(promise, next, fail) => {
	promise.then((value) => { next(value); }, (error) => { fail(error); }).catch(() => {});
}`;

/**
 * What a program does that `writeRunning` wrote: each value that it records, how it ends and what
 * the functions give that it keeps. A function shows which one it is by the number in its code.
 */
function traceOf(source: string, run: Run, evaluate: (script: string) => unknown) {
	const watch = evaluate(WATCH) as (...values: ReadonlyArray<unknown>) => void;
	const trace: Array<string> = [];
	const kept: Array<unknown> = [];
	let fuel = FUEL;
	let calls = CALLS;
	let nested = 0;

	const show = (value: unknown, depth = 0): string => {
		if (typeof value === "function") {
			const code = codeOf.get(value);
			// The code of a function starts after its brace.
			const text =
				code === undefined ? String(value) : source.slice(Math.max(0, code.entry - 2));
			const isMarked =
				Object.hasOwn(value, "prototype") ||
				(code === undefined ? text.startsWith("async") : code.async === true);
			const mark = isMarked ? markIn(text) : undefined;
			return `[${value.name} ${value.length} ${mark ?? ""}]`;
		}
		if (typeof value === "string") return JSON.stringify(value.slice(0, 40));
		if (typeof value !== "object" || value === null) return String(value);
		if (Error.isError(value)) return value.name;
		if (Object.hasOwn(value, "globalThis")) return "globalThis";
		if (depth > 1) return "{}";
		const fields = Reflect.ownKeys(value).map(
			(key) => `${String(key)}: ${show(Reflect.get(value, key), depth + 1)}`,
		);
		return `{${fields.join(", ")}}`;
	};
	const record: Helper = (value) => {
		if (--fuel < 0) throw new RangeError("the program goes on for too long");
		trace.push(show(value));
		return value;
	};
	const goOnWith = (result: unknown): void => {
		if (typeof result !== "object" || result === null) return;
		const { next, then } = result as Record<string, unknown>;
		if (typeof then === "function") watch(result, record, record);
		if (typeof next !== "function") return;
		for (const step of STEPS[calls % STEPS.length]!)
			try {
				record((result as Generator)[step](step));
			} catch (error) {
				if (error instanceof Unsupported) throw error;
				record(error);
			}
	};
	const call: Helper = (value) => {
		if (typeof value !== "function" || --calls < 0 || nested > MOST_NESTED) return value;
		nested++;
		try {
			const result = (value as () => unknown)();
			goOnWith(result);
			return result;
		} finally {
			nested--;
		}
	};
	const keep: Helper = (value) => {
		kept.push(value);
	};
	const attempt = (action: () => unknown) => {
		try {
			trace.push(show(action()));
		} catch (error) {
			if (error instanceof Unsupported) throw error;
			trace.push(
				error instanceof BrokenClaim
					? `claims: ${error.message}`
					: `throws ${show(error)}`,
			);
		}
	};

	return {
		trace,
		start: () => {
			attempt(() => run(record, call, keep));
		},
		finish: () => {
			for (const value of kept.slice(0, 40)) {
				fuel = Math.max(fuel, 5);
				attempt(() => call(value));
			}
		},
	};
}

/**
 * Runs a program with a time limit in `context`, or else in this one, whose global object it
 * leaves as it was.
 */
function isolated(source: string, run: Run, context?: Context): ReadonlyArray<string> {
	const evaluate = (script: string): unknown =>
		context === undefined
			? runInThisContext(script, { timeout: TIMEOUT_MS })
			: runInContext(script, context, { timeout: TIMEOUT_MS });
	const shared = evaluate("globalThis") as Record<string, unknown>;
	const before = new Set(Reflect.ownKeys(shared));
	const prototypes = new Set(
		[Function, shared.Function as FunctionConstructor].map((each) => each.prototype),
	);
	const { trace, start, finish } = traceOf(
		source,
		(t, c, k) => {
			Object.assign(shared, { t, c, k });
			// Asking a function how to dispose of it calls it, before what gets it has a value.
			for (const prototype of prototypes)
				Object.defineProperty(prototype, Symbol.dispose, {
					configurable: true,
					get(this: unknown) {
						c(this);
						return () => undefined;
					},
				});
			return run(t, c, k);
		},
		evaluate,
	);
	try {
		for (const part of [start, finish]) {
			Object.assign(shared, { runWritten: part });
			evaluate("runWritten()");
		}
	} finally {
		for (const name of Reflect.ownKeys(shared))
			if (!before.has(name)) Reflect.deleteProperty(shared, name);
		for (const prototype of prototypes) Reflect.deleteProperty(prototype, Symbol.dispose);
	}
	const [failure] = lateFailures.splice(0);
	if (failure instanceof Error) throw failure;
	return trace;
}

/** Runs the jobs of promises before a script in it ends, so within the time limit of that. */
const waiting = createContext({}, { microtaskMode: "afterEvaluate" });

/** What a CommonJS file gets, in the order of the parameters of its wrapper. */
const wrapped = () => [{}, undefined, {}, "written.js", ""];

/** What V8 does with a program. Throws a `SyntaxError` for what is none. */
export function traceInEngine(goal: RunningGoal, source: string): ReadonlyArray<string> {
	const made = (text: string) => runInThisContext(`(${text})`) as Run;
	switch (goal) {
		case "suspending":
			return isolated(source, runInContext(`(${source})`, waiting) as Run, waiting);
		case "function":
			return isolated(source, made(source));
		case "module": {
			const run = made(`function () { "use strict"; ${withoutExports(source)}\n}`);
			return isolated(source, () => Reflect.apply(run, undefined, []));
		}
		case "commonjs": {
			const names = "exports, require, module, __filename, __dirname";
			const run = made(`function (${names}) { ${source}\n}`);
			const values = wrapped();
			return isolated(source, () => {
				Reflect.apply(run, values[0], values);
			});
		}
		case "script": {
			// What a script declares can't be taken back, so each has a global object of its own.
			const script = new Script(source);
			const context = createContext({});
			return isolated(source, () => void script.runInContext(context), context);
		}
		case "eval": {
			// Text that is no program has to throw here, and not while it runs.
			void new Script(source);
			const context = createContext({});
			const run = runInContext("(text) => { (0, eval)(text); }", context) as Helper;
			return isolated(source, () => run(source), context);
		}
	}
}

const FILES = {
	suspending: "written.js",
	function: "written.js",
	module: "written.mjs",
	commonjs: "written.cjs",
	script: "written.js",
	eval: "written.js",
};

/** Evaluates a script while another one runs, whose end is what jobs wait for. */
const inWaiting = runInContext("(script) => (0, eval)(script)", waiting) as (
	script: string,
) => unknown;

/** The observable trace of a program evaluated from its lowered records. */
export function traceOfRecords(goal: RunningGoal, source: string): ReadonlyArray<string> {
	const isFunction = goal === "function" || goal === "suspending";
	const isEval = goal === "eval";
	const isScript = isFunction || isEval || goal === "script";
	const module = lowerModule(FILES[goal], "dependency", source, {
		...analyzeOptions(isScript ? "sloppy" : goal),
		...((isFunction || isEval) && { evalPolicy: true }),
		...(isEval && { evalCode: true }),
	});
	const { declarations } = module;
	if (isFunction) {
		const { families, names } = declarations.find(({ name }) => name === "f")!;
		const { ir } = families.get("f")!;
		const program = { ir, families, names };
		return goal === "suspending"
			? isolated(source, (...values) => evaluated(program, values, inWaiting), waiting)
			: isolated(source, (...values) => evaluated(program, values));
	}
	const constants = new Map(
		analyzeLoweredModule(module).outline.constants.map(
			({ name, expression }) => [name, expression] as const,
		),
	);
	return isolated(source, () => {
		evaluateFile(declarations, constants, goal === "commonjs" ? wrapped() : undefined);
	});
}
