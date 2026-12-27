import type { Choices, ProgramShape } from "./syntax.ts";

const NAMES = ["a", "b", "c", "d", "e", "f"];
const LITERALS = [
	"1",
	"-1",
	'"s"',
	"`t`",
	"true",
	"null",
	"undefined",
	"2n",
	"/r/",
	"0.5",
];
const HOST = ["u", "v"];

/**
 * A program of variables that use each other, before and after their declarations and with
 * statements in between. Which of them a compiler can take for constants, move out of the body or
 * leave out depends on that order, which programs of random statements seldom have.
 */
export function writeVariables(
	choices: Choices,
	{ goal, isTyped, withClasses, withSuspension }: ProgramShape,
): string {
	const names = NAMES.slice(0, 2 + choices.below(NAMES.length - 1));
	const waiting = [...names];
	const assignable: Array<string> = [];
	const any = () => choices.of(choices.chance(0.9) ? names : HOST);
	const result = () =>
		choices.weighted([
			[6, any],
			[2, () => `[${any()}, ${any()}]`],
			[1, () => `${any()}()`],
			[1, () => `${any()} + ${any()}`],
			[1, () => `() => ${any()}`],
			[1, () => `${any()}.p`],
		])();
	const type = () => (isTyped && choices.chance(0.2) ? ": unknown" : "");
	const taker = () =>
		choices.weighted([
			[6, () => `() => ${result()}`],
			[2, () => `()${type()} => { return ${result()}; }`],
			[2, () => `function () { return ${result()}; }`],
			[1, () => `(p${type()}) => p + ${any()}`],
			[1, () => `(p = ${any()}) => p`],
			[withSuspension ? 1 : 0, () => `async () => await ${any()}`],
			[withSuspension ? 1 : 0, () => `function* () { yield ${any()}; }`],
		])();
	const members = () =>
		choices.of([
			() => `q() { return ${result()}; }`,
			() => `static p = ${value()};`,
			() => `p = ${value()};`,
			() => `static { ${any()}; }`,
			() => `static q() { return ${result()}; }`,
		])();
	const value = (): string =>
		choices.weighted([
			[8, () => choices.of(LITERALS)],
			[7, taker],
			[2, any],
			[2, () => `[${any()}, ${taker()}]`],
			[1, () => `{ p: ${choices.of(LITERALS)} }`],
			[1, () => `{ p: ${any()}, q() { return ${any()}; } }`],
			[1, () => `${any()}()`],
			[1, () => `${choices.of(HOST)}(${taker()})`],
			[1, () => `${any()} ? ${any()} : ${choices.of(LITERALS)}`],
			[withClasses ? 1 : 0, () => `class { ${members()} }`],
			[1, () => `Object.freeze([${choices.of(LITERALS)}])`],
		])();
	const declaration = (name: string) =>
		choices.weighted([
			[8, () => `const ${name}${type()} = ${value()};`],
			[
				3,
				() => {
					assignable.push(name);
					return `let ${name}${choices.chance(0.8) ? ` = ${value()}` : ""};`;
				},
			],
			[
				2,
				() => {
					assignable.push(name);
					return `var ${name}${choices.chance(0.8) ? ` = ${value()}` : ""};`;
				},
			],
			[2, () => `function ${name}() { return ${result()}; }`],
			[withClasses ? 1 : 0, () => `class ${name} { ${members()} }`],
			[1, () => `const { ${name} } = ${any()};`],
			[1, () => `const [${name} = ${value()}] = ${any()};`],
		])();
	const statement = () =>
		choices.weighted([
			[3, () => `${any()};`],
			[3, () => `${any()}();`],
			[3, () => `${choices.of(HOST)}(${any()}, ${taker()});`],
			[2, () => ";"],
			[1, () => "{}"],
			[1, () => `{ const p = ${any()}; ${choices.of(HOST)}(() => p); }`],
			[1, () => `if (${any()}) ${any()}();`],
			[1, () => `for (const p of ${any()}) ${choices.of(HOST)}(() => [p, ${any()}]);`],
			[1, () => `for (var p of ${any()}) ${choices.of(HOST)}(() => p);`],
			[
				assignable.length > 0 ? 2 : 0,
				() =>
					`${choices.of(assignable)} ${choices.of(["=", "=", "+=", "??="])} ${value()};`,
			],
			[
				assignable.length > 0 ? 1 : 0,
				() => `${choices.of(HOST)}(() => { ${choices.of(assignable)} = ${any()}; });`,
			],
		])();
	const body: Array<string> = [];
	const exported = new Set<string>();
	while (waiting.length > 0) {
		if (choices.chance(0.35)) {
			body.push(statement());
			continue;
		}
		const name = waiting.splice(choices.below(waiting.length), 1)[0]!;
		const isExported = goal === "module" && choices.chance(0.2);
		if (isExported) exported.add(name);
		body.push(`${isExported ? "export " : ""}${declaration(name)}`);
	}
	while (choices.chance(0.6)) body.push(statement());
	const listed = names.filter((name) => !exported.has(name) && choices.chance(0.3));
	if (goal === "module" && listed.length > 0)
		body.splice(choices.below(body.length + 1), 0, `export { ${listed.join(", ")} };`);
	if (goal === "commonjs" && choices.chance(0.6))
		body.push(
			choices.of([
				() => `module.exports = { ${any()}, q: ${any()} };`,
				() => `exports.${any()} = ${any()};`,
			])(),
		);
	return body.join("\n");
}
