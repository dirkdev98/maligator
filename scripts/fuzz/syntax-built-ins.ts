import type { Choices, ProgramShape } from "./syntax.ts";

const PATHS = [
	"Math",
	"Object",
	"Array.prototype",
	"Object.prototype",
	"String.prototype",
	"Function.prototype",
	"Promise",
	"Reflect",
	"globalThis",
	"globalThis.Math",
	"globalThis.Array.prototype",
	"(Math)",
	"Array.prototype.at",
	"Object.nope",
	"undefined",
	"a",
	"a.prototype",
];
const KEYS = [
	"at",
	"max",
	"is",
	"nope",
	"prototype",
	"__proto__",
	"constructor",
	"toString",
	"Math",
];
const NAMES = ["a", "b", "Math", "Object", "Array"];

/**
 * A program that writes to built-ins, mostly under a test of whether they are there. Which of those
 * writes a compiler reports depends on what the tests around and ahead of them can say, which
 * programs of random statements seldom have.
 */
export function writeBuiltIns(
	choices: Choices,
	{ goal, isTyped, withClasses }: ProgramShape,
): string {
	let left = 4 + choices.below(20);
	const path = () => choices.of(PATHS);
	const key = () =>
		choices.chance(0.9)
			? JSON.stringify(choices.of(KEYS))
			: choices.of(["a", "0", "`at`"]);
	const member = () => {
		const type = isTyped && choices.chance(0.1) ? "!" : "";
		return choices.chance(0.75)
			? `${path()}${type}.${choices.of(KEYS)}`
			: `${path()}${type}[${key()}]`;
	};
	const target = () =>
		choices.weighted<() => string>([
			[8, member],
			[2, () => choices.of(NAMES)],
			[1, () => `(${member()})`],
		])();
	const value = (): string =>
		choices.weighted<() => string>([
			[6, () => choices.of(["a", "1", "null", "undefined", "{}", "{ at: a }", "[]"])],
			[3, () => choices.of([path(), member()])],
			[1, () => `function () { ${statements(2)} }`],
			[1, () => `() => { ${statements(2)} }`],
			[1, () => `(a) => (${write()})`],
			[1, () => `${test()} ? ${value()} : ${value()}`],
			[1, () => `(${write()})`],
		])();
	const write = (): string =>
		choices.weighted<() => string>([
			[8, () => `${target()} = ${value()}`],
			[1, () => `${target()} ${choices.of(["+=", "||=", "&&=", "??="])} ${value()}`],
			[1, () => `${target()}${choices.of(["++", "--"])}`],
			[1, () => `${choices.of(["++", "--"])}${target()}`],
			[1, () => `delete ${member()}`],
			[
				3,
				() =>
					`${choices.of(["Object.defineProperty", "Reflect.defineProperty", "Reflect.set"])}(${path()}, ${key()}, ${value()})`,
			],
			[
				2,
				() =>
					`${choices.of(["Object.assign", "Object.defineProperties"])}(${path()}, ${value()})`,
			],
			[
				2,
				() =>
					`${choices.of(["Object", "Reflect"])}.setPrototypeOf(${path()}, ${choices.of(["null", "Object.prototype", "Function.prototype", "a"])})`,
			],
			[1, () => `[${target()}, ${target()} = ${value()}] = ${value()}`],
			[1, () => `({ a: ${target()}, ...${target()} } = ${value()})`],
		])();
	const test = (): string =>
		choices.weighted<() => string>([
			[4, () => choices.of([path(), member()])],
			[
				3,
				() =>
					`typeof ${choices.of([path(), member()])} ${equals()} ${choices.of(['"function"', '"object"', '"undefined"', "a"])}`,
			],
			[
				2,
				() =>
					`${choices.of([path(), member()])} ${equals()} ${choices.of(["undefined", "null", "void 0", "a", path()])}`,
			],
			[
				1,
				() =>
					`${choices.of(["undefined", "null", '"function"'])} ${equals()} ${member()}`,
			],
			[1, () => `${key()} in ${path()}`],
			[1, () => `Object.hasOwn(${path()}, ${key()})`],
			[1, () => `${path()}.hasOwnProperty(${key()})`],
			[1, () => `Object.prototype.hasOwnProperty.call(${path()}, ${key()})`],
			[4, () => `!(${test()})`],
			[2, () => `(${test()}) ${choices.of(["&&", "||", "??"])} (${test()})`],
			[1, () => `(a, ${test()})`],
			[1, () => choices.of(["a", "1", "true", "null", "a?.b"])],
		])();
	const equals = () => choices.of(["===", "!==", "==", "!="]);
	const leave = () => choices.of(["return;", "return a;", "throw a;", "return;"]);
	const statements = (most: number): string =>
		Array.from({ length: 1 + choices.below(most) }, statement).join(" ");
	const inFunction = (): string =>
		`${choices.chance(0.5) ? `if (${test()}) ${choices.of([leave(), `{ ${leave()} }`, `{ a(); ${leave()} }`])} ` : ""}${statements(3)}`;
	const statement = (): string => {
		if (left-- <= 0) return `${write()};`;
		return choices.weighted<() => string>([
			[6, () => expression(write())],
			[4, () => `if (${test()}) ${body()}`],
			[2, () => `if (${test()}) ${body()} else ${body()}`],
			[3, () => expression(`(${test()}) ${choices.of(["&&", "||", "??"])} (${write()})`)],
			[1, () => expression(`(${test()}) ? ${write()} : ${write()}`)],
			[
				3,
				() =>
					`function ${choices.of(["f", "g", "h"])}${left}(${parameters()}) { ${inFunction()} }`,
			],
			[3, () => expression(`(() => { ${inFunction()} })()`)],
			[2, () => expression(`a(function (${parameters()}) { ${inFunction()} })`)],
			[1, () => `{ ${statements(3)} }`],
			[1, () => `for (${target()} of a) ${body()}`],
			[1, () => `for (a in ${path()}) ${body()}`],
			[1, () => `while (${test()}) ${body()}`],
			[
				1,
				() =>
					`try { ${statements(2)} } catch (${choices.of(NAMES)}) { ${statements(2)} }`,
			],
			[
				1,
				() => `switch (a) { case ${test()}: ${statements(2)} default: ${statements(1)} }`,
			],
			[
				1,
				() => {
					const label = `label${left}`;
					return `${label}: { ${statements(2)} break ${label}; }`;
				},
			],
			[1, () => `{ let ${choices.of(NAMES)}; ${statements(2)} }`],
			[
				withClasses ? 2 : 0,
				() =>
					`(class { static { ${statements(2)} } ${choices.of(["at", "static at"])} = ${value()}; max() { ${inFunction()} } });`,
			],
		])();
	};
	const expression = (text: string) =>
		/^(?:\{|function|class|let)/.test(text) ? `(${text});` : `${text};`;
	const body = () => (choices.chance(0.5) ? `{ ${statements(2)} }` : `${write()};`);
	const parameters = () =>
		choices.weighted([
			[6, ""],
			[2, choices.of(NAMES)],
			[1, `a = ${choices.of(PATHS)}`],
		]);
	const lines: Array<string> = [];
	if (goal === "module" && choices.chance(0.1)) lines.push('import Math from "./x.js";');
	if (choices.chance(0.1)) lines.push(`var ${choices.of(NAMES)};`);
	do lines.push(statement());
	while (left > 0 && lines.length < 8);
	return lines.join("\n");
}
