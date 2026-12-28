import { NameTable } from "../../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../../src/compiler/frontend/rejection.ts";

/**
 * Has a compiler of its own and evaluates text, for which its executable links the same
 * modules of the compiler once more.
 */
// oxlint-disable-next-line no-eval -- the runtime compiler is what this links twice.
const evaluate = eval;
const accepts = (text: string) =>
	!(
		parseProgram(text, {
			goal: "script",
			commonJS: false,
			strict: false,
			dialect: "javascript",
			names: new NameTable(0),
		}) instanceof Rejection
	);
const evaluates = (text: string) => {
	try {
		return evaluate(text) as unknown;
	} catch (error) {
		return (error as Error).name;
	}
};
for (const text of [
	"1 + 2",
	"let let = 1",
	"class A { #a = 4; get() { return this.#a; } } new A().get()",
])
	process.stdout.write(`${accepts(text)} ${String(evaluates(text))} ${accepts(text)}\n`);
