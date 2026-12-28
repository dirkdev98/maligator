import type { Choices } from "./syntax.ts";

/**
 * The names of a running program. It gets `t`, which records and returns a value, `c`, which calls
 * a value that is a function, and `k`, which keeps a function that is called at the end.
 */
export const RUNNING_PARAMETERS = "t, c, k";

const NAMES = ["a", "b", "c1", "d", "e"];
/** Sizes that find different things: a small program has few names between two that meet. */
export const RUNNING_SIZES = [6, 10, 14, 18, 24, 32, 48];
const LITERALS = ["0", "1", "2", '"s"', "true", "null", "undefined"];

type Kind = "let" | "const" | "class" | "function" | "var";

interface Scope {
	readonly names: Map<string, Kind | "parameter" | "caught">;
	readonly around: Scope | undefined;
	readonly isFunction: boolean;
	/** Whether nothing lexical in the scope around the statements may have one of its names. */
	readonly isHead?: boolean;
}

/**
 * Which function or class of a program has this text: the number that each of them starts with,
 * where two that are called alike differ. A class and its constructor start with the same one.
 */
export function markIn(text: string): string | undefined {
	const [, statement, method] = /\{ (?:(\d+);|(\d+)\(\) \{\})/.exec(text) ?? [];
	return statement ?? method;
}

/** A program is a function `f`, in which others can wait, or else the code of a file. */
export const RUNNING_GOALS = [
	"function",
	"suspending",
	"module",
	"commonjs",
	"script",
	"eval",
] as const;
export type RunningGoal = (typeof RUNNING_GOALS)[number];

/** How a function starts, which says where it can wait: at a `yield`, an `await` or nowhere. */
type Form = "function" | "function*" | "async function";

/** The code of a module as statements of a strict function, which has no imports or exports. */
export function withoutExports(text: string): string {
	return text.replaceAll(/export \{[^}]*\};/g, "").replaceAll("export ", "");
}

/**
 * A function `f` that ends by itself, or the code of a file, whose order of effects depends on which variable each name
 * is and when that has its value. A scope chooses its names before its statements, so that those
 * use them early, late and from closures.
 *
 * Only `c` calls a function from inside another one, as it stops after a number of calls. No name
 * is converted to a string, because that would show the source of a function.
 */
export function writeRunning(
	choices: Choices,
	size: number,
	goal: RunningGoal = "function",
): string {
	// The fewer there are, the more often one of them hides or merges with another.
	const names = NAMES.slice(0, choices.of([1, 2, 2, 3, 5]));
	let isStrict = goal === "module" || choices.chance(0.35);
	const directive = isStrict ? '"use strict"; ' : "";
	const withEval = goal === "function" && choices.chance(0.2);
	let budget = size;
	let depth = 0;
	let labels = 0;
	let made = 0;
	/** How many functions are around the code, each with whether it has `arguments`. */
	const functions: Array<boolean> = [];
	/** How the function around the code starts. */
	let form: Form = "function";
	const loops: Array<"loop" | "block"> = [];

	const visible = (scope: Scope): Array<string> => {
		const found = new Set<string>();
		for (let at: Scope | undefined = scope; at !== undefined; at = at.around)
			for (const name of at.names.keys()) found.add(name);
		return [...found];
	};
	const any = (scope: Scope) => {
		const own = [...scope.names.keys()];
		if (own.length > 0 && choices.chance(0.5)) return choices.of(own);
		const all = visible(scope);
		return all.length === 0 ? choices.of(LITERALS) : choices.of(all);
	};
	const target = (scope: Scope) => {
		const all = visible(scope);
		return all.length === 0 ? "t.x" : choices.of(all);
	};
	const inFunction = <T>(hasArguments: boolean, write: () => T, own?: Form): T => {
		functions.push(hasArguments);
		const outer = loops.splice(0);
		const outerForm = form;
		form = own ?? "function";
		const result = write();
		form = outerForm;
		loops.push(...outer);
		functions.pop();
		return result;
	};
	const scopeIn = (around: Scope, isFunction = false, isHead = false): Scope => ({
		names: new Map(),
		around,
		isFunction,
		isHead,
	});

	function expression(scope: Scope): string {
		budget--;
		if (depth > 3 || budget < 0)
			return choices.of([() => any(scope), () => choices.of(LITERALS)])();
		depth++;
		const inner = () => expression(scope);
		const written = choices.weighted([
			[6, () => any(scope)],
			[4, () => choices.of(LITERALS)],
			[5, () => `t(${inner()})`],
			[4, () => `(() => ${inFunction(false, inner)})`],
			[2, () => `c(${any(scope)})`],
			[2, () => `c(() => ${inFunction(false, inner)})`],
			[3, () => `(${target(scope)} = ${inner()})`],
			[
				1,
				() => `(${target(scope)} ${choices.of(["??=", "&&=", "||=", "-="])} ${inner()})`,
			],
			[1, () => `${target(scope)}++`],
			[2, () => `typeof ${any(scope)}`],
			[1, () => `(${inner()}, ${inner()})`],
			[1, () => `(${inner()} ? ${inner()} : ${inner()})`],
			[1, () => `(${inner()} ${choices.of(["&&", "||", "??"])} ${inner()})`],
			[1, () => `[${inner()}, ${inner()}][${choices.of(["0", "1"])}]`],
			[1, () => `({ p: ${inner()}, m() { return ${inFunction(true, inner)}; } })`],
			[2, () => functionText(scope, choices.chance(0.4) ? choices.of(names) : "")],
			[1, () => `(${classText(scope, choices.chance(0.4) ? choices.of(names) : "")})`],
			[
				1,
				() => `c(${functionText(scope, choices.chance(0.4) ? choices.of(names) : "")})`,
			],
			[functions.at(-1) === true ? 1 : 0, () => `arguments[${choices.of(["0", "1"])}]`],
			[functions.at(-1) === true ? 1 : 0, () => `(arguments[0] = ${inner()})`],
			[functions.length === 1 ? 1 : 0, () => `${any(scope)}?.()`],
			[functions.length === 1 ? 1 : 0, () => `new (${classText(scope, "")})().p`],
			[1, () => `t(this === undefined)`],
			[withEval ? 3 : 0, () => evaluated(scope)],
			[goal === "suspending" ? 2 : 0, () => `c(${asyncArrow(scope)})`],
			[form === "function*" ? 6 : 0, () => `(yield ${inner()})`],
			[form === "function*" ? 1 : 0, () => `(yield* [${inner()}, ${inner()}])`],
			[form === "function*" ? 1 : 0, () => `(yield* c(${any(scope)}))`],
			[form === "async function" ? 6 : 0, () => `(await ${inner()})`],
			[form === "async function" ? 2 : 0, () => `(await c(${any(scope)}))`],
		])();
		depth--;
		return /^(?:async )?function/.test(written) ? `(${written})` : written;
	}

	const anyForm = (): Form =>
		goal === "suspending"
			? choices.of(["function", "function*", "function*", "async function"])
			: "function";

	function functionText(scope: Scope, name: string, own = anyForm()): string {
		return `${own} ${name}${rest(scope, own)}`;
	}

	function asyncArrow(scope: Scope): string {
		const mark = made++;
		const result = inFunction(false, () => expression(scope), "async function");
		return `async () => { ${mark}; return ${result}; }`;
	}

	/** A direct `eval`, or what is one unless a name in the program hides the function. */
	function evaluated(scope: Scope): string {
		const name = any(scope);
		if (!names.includes(name)) return name;
		const text = choices.weighted([
			[4, name],
			[1, `typeof ${name}`],
			[2, `${name} = 7`],
		]);
		return `eval("${text}")`;
	}

	/** The parameters and body of a function in `around`. */
	function rest(around: Scope, own: Form = "function"): string {
		const scope = scopeIn(around, true, true);
		const parameters: Array<string> = [];
		const isPlain = choices.chance(0.6);
		const count = choices.below(3);
		return inFunction(true, () => {
			const chosen = Array.from({ length: count }, () => choices.of(names));
			for (const name of chosen) scope.names.set(name, "parameter");
			const isValid = isPlain ? !isStrict : false;
			for (const [index, name] of chosen.entries()) {
				if (!isValid && chosen.indexOf(name) !== index) continue;
				parameters.push(
					isPlain
						? name
						: choices.of([
								() => name,
								() => `${name} = ${expression(scope)}`,
								() => `{ p: ${name} = ${expression(scope)} } = {}`,
								() => `[${name} = ${expression(scope)}] = [${expression(around)}]`,
							])(),
				);
			}
			const body = isPlain ? scope : scopeIn(scope, true);
			// Its parameters can't wait.
			form = own;
			return `(${parameters.join(", ")}) { ${made++}; ${statements(body)} }`;
		});
	}

	function classText(around: Scope, name: string): string {
		const outside = isStrict;
		isStrict = true;
		const written = strictClass(around, name);
		isStrict = outside;
		return written;
	}

	function strictClass(around: Scope, name: string): string {
		const scope = scopeIn(around);
		const mark = made++;
		if (name !== "") scope.names.set(name, "class");
		const member = () =>
			choices.weighted([
				[2, () => `p = ${inFunction(false, () => expression(scope))};`],
				[2, () => `static p = ${inFunction(false, () => expression(scope))};`],
				[1, () => `m() { return ${inFunction(true, () => expression(scope))}; }`],
				[1, () => `static [t("x")] = ${inFunction(false, () => expression(scope))};`],
				[
					4,
					() => `static { ${inFunction(false, () => statements(scopeIn(scope, true)))} }`,
				],
				[
					1,
					() =>
						`constructor() ${inFunction(true, () => `{ ${mark}; ${statements(scopeIn(scope, true))} }`)}`,
				],
			])();
		const members = Array.from({ length: 1 + choices.below(2) }, member);
		const own = members.filter(
			(each, index) =>
				!each.startsWith("constructor") ||
				members.findIndex((other) => other.startsWith("constructor")) === index,
		);
		return `class ${name}${name === "" ? "" : " "}{ ${mark}() {} ${own.join(" ")} }`;
	}

	/** Whether a declaration of `kind` can have that name here. */
	function fits(scope: Scope, name: string, kind: Kind): boolean {
		const own = scope.names.get(name);
		if (kind === "function" && !scope.isFunction)
			for (let at = scope.around; at?.isFunction === false; at = at.around)
				// V8 gives the variable of the function to the inner one too, unlike the specification.
				if (at.names.get(name) === "function") return false;
		if (kind !== "var" && !(kind === "function" && scope.isFunction))
			return (
				own === undefined &&
				!(scope.around?.isHead === true && scope.around.names.has(name))
			);
		for (let at: Scope | undefined = scope; at !== undefined; at = at.around) {
			const there = at.names.get(name);
			if (there === "let" || there === "const" || there === "class") return false;
			if (there === "function" && !at.isFunction) return false;
			if (at.isFunction) return true;
		}
		return true;
	}

	function declaration(scope: Scope, name: string, kind: Kind): string {
		const value = () => expression(scope);
		switch (kind) {
			case "class":
				return classText(scope, name);
			case "function":
				return functionText(scope, name);
			case "const":
				return choices.weighted([
					[5, () => `const ${name} = ${value()};`],
					[1, () => `const { p: ${name} = ${value()} } = {};`],
				])();
			case "let":
			case "var":
				return choices.weighted([
					[5, () => `${kind} ${name} = ${value()};`],
					[2, () => `${kind} ${name};`],
					[1, () => `${kind} [${name} = ${value()}] = [];`],
				])();
		}
	}

	/** Chooses what a scope declares, so that everything written in it knows the names. */
	function plan(
		scope: Scope,
		least: number,
		most: number,
	): Array<readonly [string, Kind]> {
		const planned: Array<readonly [string, Kind]> = [];
		for (let left = least + choices.below(most - least); left > 0; left--) {
			const name = choices.of(names);
			const kind = choices.weighted<Kind>([
				[4, "let"],
				[2, "const"],
				[1, "class"],
				[3, "function"],
				[4, "var"],
			]);
			if (!fits(scope, name, kind)) continue;
			planned.push([name, kind]);
			// A function keeps being one for the scopes that a `var` of its name passes.
			if (kind !== "var" || !scope.names.has(name)) scope.names.set(name, kind);
			if (kind !== "var") continue;
			for (let at: Scope | undefined = scope; at !== undefined; at = at.around) {
				if (!at.names.has(name)) at.names.set(name, "var");
				if (at.isFunction) break;
			}
		}
		return planned;
	}

	/** The statements of a scope that already has its parameters, if any. */
	function statements(scope: Scope, least = 0): string {
		depth++;
		const planned = plan(scope, least, 4);
		const written: Array<string> = [];
		let more = budget < 0 ? 0 : 1 + choices.below(depth > 3 ? 2 : 4);
		while (planned.length > 0 || more > 0) {
			if (planned.length > 0 && (more === 0 || choices.chance(0.4)))
				written.push(
					declaration(scope, ...planned.splice(choices.below(planned.length), 1)[0]!),
				);
			else {
				written.push(statement(scope));
				more--;
			}
		}
		// What each name has in the end, also where nothing used it before.
		if (scope.isFunction || choices.chance(0.3))
			for (const name of scope.names.keys()) written.push(`t(${name});`);
		if (scope.isFunction && functions.at(-1) === true && choices.chance(0.5))
			written.push(`return ${expression(scope)};`);
		depth--;
		return written.join(" ");
	}

	const block = (scope: Scope) => `{ ${statements(scopeIn(scope))} }`;
	const body = (scope: Scope, kind: "loop" | "block") => {
		loops.push(kind);
		const written = block(scope);
		loops.pop();
		return written;
	};

	/** What a `using` takes, which looks at a variable when it is asked how to dispose and then. */
	const resource = (scope: Scope) =>
		choices.of([
			() =>
				`{ get [Symbol.dispose]() { ${any(scope)}; return () => t(${any(scope)}); } }`,
			() => `{ [Symbol.dispose]() { t(${any(scope)}); } }`,
			() =>
				`Object.assign(() => ${any(scope)}, { [Symbol.dispose]() { t(${any(scope)}); } })`,
			() => "null",
			// The program that runs it lets a function be asked, which calls that function.
			() => `() => ${any(scope)}`,
		])();

	/** A declaration that has to find its place through a few scopes with names of their own. */
	function nested(scope: Scope, left = 1 + choices.below(3)): string {
		if (left === 0) return `{ ${statements(scopeIn(scope), 1)} }`;
		const name = choices.of(names);
		const headed = (kind: Kind | "caught") => {
			const head = scopeIn(scope, false, kind === "caught");
			head.names.set(name, kind);
			return `{ ${nested(head, left - 1)} }`;
		};
		return choices.weighted([
			[2, () => `{ ${nested(scopeIn(scope), left - 1)} t(${any(scope)}); }`],
			[
				3,
				() => `try { throw ${expression(scope)}; } catch (${name}) ${headed("caught")}`,
			],
			[1, () => `try { throw 1; } catch { ${nested(scopeIn(scope), left - 1)} }`],
			[1, () => `try {} finally { ${nested(scopeIn(scope), left - 1)} }`],
			[1, () => `for (let ${name} of [1]) ${headed("let")}`],
			[1, () => `{ using ${name} = ${resource(scope)}; ${headed("const")} }`],
			[1, () => `switch (0) { case 0: ${nested(scopeIn(scope), left - 1)} }`],
			[1, () => `if (true) { ${nested(scopeIn(scope), left - 1)} }`],
			[
				isStrict ? 0 : 1,
				() => `with ({ ${name}: 1 }) { ${nested(scopeIn(scope), left - 1)} }`,
			],
		])();
	}

	function loop(scope: Scope): string {
		const head = scopeIn(scope);
		const name = choices.of(names);
		const kind = choices.of(["let", "const", "var"] as const);
		const isVariable = kind === "var";
		if (isVariable && !fits(head, name, "var")) return `t(${any(scope)});`;
		for (let at: Scope | undefined = head; at !== undefined; at = at.around) {
			if (!at.names.has(name)) at.names.set(name, kind);
			if (!isVariable || at.isFunction) break;
		}
		const items = () => `[${expression(head)}, ${expression(head)}]`;
		return choices.weighted([
			[
				kind === "const" ? 0 : 4,
				() =>
					`for (${kind} ${name} = 0; t(${name}) < 2; ${choices.of([
						() => `${name}++`,
						() => `${name}++, k(() => ${name})`,
						() => `k(() => ${name}++), ${name}++`,
					])()}) ${body(head, "loop")}`,
			],
			[3, () => `for (${kind} ${name} of ${items()}) ${body(head, "loop")}`],
			[1, () => `for (${kind} ${name} in { p: 1, q: 2 }) ${body(head, "loop")}`],
			[
				1,
				() =>
					`for (${kind} [${name} = ${expression(head)}] of [[], [1]]) ${body(head, "loop")}`,
			],
			[
				1,
				() =>
					`for (${kind} ${name} = ${expression(head)}; t(true);) { ${statements(scopeIn(head))} break; }`,
			],
		])();
	}

	function statement(scope: Scope): string {
		budget--;
		if (depth > 5 || budget < 0) return `t(${any(scope)});`;
		const inner = () => expression(scope);
		return choices.weighted([
			[5, () => `t(${any(scope)});`],
			[4, () => `k(() => ${inFunction(false, inner)});`],
			[3, () => `k(() => ${any(scope)});`],
			[3, () => `${target(scope)} = ${inner()};`],
			[3, () => `try { t(${inner()}); } catch (x) { t(x.name); }`],
			[2, () => `t(${inner()});`],
			[
				2,
				() =>
					`if (${inner()}) ${block(scope)}${choices.chance(0.3) ? ` else ${block(scope)}` : ""}`,
			],
			[2, () => block(scope)],
			[4, () => `${nested(scope)} t(${any(scope)});`],
			[4, () => loop(scope)],
			[
				3,
				() => {
					const name = choices.of(names);
					const caught = scopeIn(scope, false, true);
					caught.names.set(name, "caught");
					const isPattern = choices.chance(0.2);
					if (isPattern) caught.names.set(name, "let");
					// What a pattern catches can't have the name of something lexical in the block.
					const handler = scopeIn(caught);
					const text = `try { ${statements(scopeIn(scope))} throw ${isPattern ? `{ p: ${inner()} }` : inner()}; } catch (${isPattern ? `{ p: ${name} }` : name}) { ${statements(handler)} }`;
					return choices.chance(0.2) ? `${text} finally ${block(scope)}` : text;
				},
			],
			[1, () => `try ${block(scope)} finally ${block(scope)}`],
			[
				functions.at(-1) === true && form !== "function" ? 3 : 0,
				() => `try ${block(scope)} finally ${block(scope)} t(${any(scope)});`,
			],
			[functions.at(-1) === true ? 1 : 0, () => `if (${inner()}) return ${inner()};`],
			[
				form === "async function" ? 2 : 0,
				() => {
					const head = scopeIn(scope);
					const name = choices.of(names);
					head.names.set(name, "let");
					const items = choices.of([
						() => `[${expression(head)}, ${expression(head)}]`,
						() => `[c(${any(head)})]`,
					])();
					return `for await (let ${name} of ${items}) ${body(head, "loop")}`;
				},
			],
			[
				2,
				() => {
					const cases = scopeIn(scope);
					loops.push("block");
					const text = `switch (t(${choices.of(["0", "1", "2"])})) { case 0: ${statements(cases)} ${choices.chance(0.5) ? "break;" : ""} default: ${statement(cases)} case 1: ${statement(cases)} }`;
					loops.pop();
					return text;
				},
			],
			[
				isStrict ? 0 : 1,
				() => `with ({ ${choices.of(names)}: ${inner()} }) ${block(scope)}`,
			],
			[loops.includes("loop") ? 1 : 0, () => `if (${inner()}) continue;`],
			[loops.length > 0 ? 1 : 0, () => `if (${inner()}) break;`],
			[
				1,
				() => {
					const label = `l${labels++}`;
					const condition = inner();
					return `${label}: { if (${condition}) break ${label}; ${statements(scopeIn(scope))} }`;
				},
			],
			[1, () => `[${target(scope)}, ${target(scope)} = ${inner()}] = [${inner()}];`],
			[1, () => `({ p: ${target(scope)} } = { p: ${inner()} });`],
		])();
	}

	/** The code of a file, which goes on after what throws in most of its statements. */
	function fileText(): string {
		// Unlike in other code, what a module declares as a function is lexical.
		const isFunction = goal !== "module";
		const scope: Scope = { names: new Map(), around: undefined, isFunction };
		const written: Array<string> = [];
		const planned = plan(scope, 1, 6);
		const exported: Array<string> = [];
		while (planned.length > 0 || budget > 0) {
			if (planned.length > 0 && (budget <= 0 || choices.chance(0.45))) {
				const [name, kind] = planned.splice(choices.below(planned.length), 1)[0]!;
				const text = declaration(scope, name, kind);
				written.push(goal === "module" && choices.chance(0.15) ? `export ${text}` : text);
				if (
					goal === "module" &&
					!written.at(-1)!.startsWith("export") &&
					choices.chance(0.1)
				)
					exported.push(name);
			} else
				written.push(
					choices.weighted([
						[4, () => `try { ${statement(scope)} } catch (x) { t(x.name); }`],
						[2, () => `k(() => ${any(scope)});`],
						[2, () => `try { t(${any(scope)}); } catch (x) { t(x.name); }`],
						[1, () => statement(scope)],
					])(),
				);
		}
		if (exported.length > 0)
			written.push(`export { ${[...new Set(exported)].join(", ")} };`);
		return written.join("\n");
	}

	if (goal !== "function" && goal !== "suspending")
		return `${goal === "module" ? "" : directive}${inFunction(false, fileText)}`;

	const own = choices.of(["let", "var"] as const);
	const outer: Scope = {
		names: new Map([["a", own]]),
		around: undefined,
		isFunction: true,
	};
	// Its own `arguments` would let it replace `t`, which is what ends its loops.
	const text = inFunction(false, () => {
		const parts: Array<string> = [];
		// One part that ends early leaves the others to run.
		while (budget > 0 && parts.length < 6)
			parts.push(
				choices.weighted([
					[3, () => `try { ${statements(scopeIn(outer))} } catch (x) { t(x.name); }`],
					[4, () => `try { (function ${rest(outer)})(); } catch (x) { t(x.name); }`],
					[2, () => statement(outer)],
				])(),
			);
		return `${own} a = 1; ${parts.join("\n")}`;
	});
	return `function f(${RUNNING_PARAMETERS}) { ${directive}${text} }`;
}
