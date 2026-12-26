import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { requireBuild } from "../../bench/poc/scaling/harness.ts";
import { INTEGER_SWITCHES } from "./integer-switches.ts";
import {
	build,
	buildsNative,
	expectControlBytes,
	outputs,
	preparedPack,
	removeProjects,
	save,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** Reads `Op.A`, `Op.B` and a name that `Op` lacks, in a module that can't change it. */
const READER = `import { Op } from "./op.js";
export const read = () => [Op.A, Op.B, Op.C].join();
`;
const OP = `export const Op = { A: 1, B: "b" };
export const own = () => Op.A;
`;
/** The runtime keeps this one in a table, which tells whether it changed. */
const INDEXED_OP = OP.replace("{", "{ 1: 'A',");
const main = (statements: string) => `import { read } from "./read.js";
import { own } from "./op.js";
${statements}
console.log(read(), own());
`;

/** Programs that change an object of constants, by what they do to it in the entry module. */
const CHANGES: Readonly<Record<string, string>> = {
	assignment: `import { Op } from "./op.js";\nconsole.log(read());\nOp.A = 2; Op.C = 3;`,
	computed: `import { Op } from "./op.js";\nfor (const key of ["A", "C"]) Op[key] = 4;`,
	deleted: `import { Op } from "./op.js";\ndelete Op.A;`,
	getter: `import { Op } from "./op.js";\nconst name = ["__define", "Getter__"].join("");\nOp[name]("A", () => 5);`,
	namespace: `import * as all from "./op.js";\nfor (const name in all) if (name === "Op") all[name].A = 6;`,
	loaded: `const all = await import("./op.js");\nall.Op.A = 7;`,
	passed: `import { Op } from "./op.js";\nconst set = (object) => { object.A = 8 };\n[set].forEach((one) => one(Op));`,
	class: `import { Op } from "./op.js";\nclass Test { static [Symbol.hasInstance](value) { value.A = 9; return true } }\nconsole.log(Op instanceof Test);`,
	replacer: `import { Op } from "./op.js";\nJSON.stringify(Op, function (key, value) { if (key === "B") this.A = 10; return value });`,
	looks: `import { Op } from "./op.js";\nconsole.log(JSON.stringify(Op), Object.entries(Op).join(), { ...Op }.A, "A" in Op);`,
};

describe.skipIf(!buildsNative)("constants of an object", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	const expectNodeOutput = (target: Project) => {
		const { product, node } = outputs(target);
		expect(product).toBe(node);
		expect(node).not.toBe("");
	};

	test("requires a successful exit even when the program printed the expected output", () => {
		const target = sourceProject({
			"main.js": 'console.log("expected"); process.exit(1);',
		});
		requireBuild("exit status fixture", build(target, pack));
		expect(() => outputs(target)).toThrow(
			expect.objectContaining({ status: 1, stdout: "expected\n" }),
		);
	});

	test.each(
		Object.entries(CHANGES).flatMap(([name, statements]) => [
			[name, statements, OP],
			[`${name}, next to an array index`, statements, INDEXED_OP],
		]),
	)("are read as they are after: %s", (_, statements, op) => {
		const target = sourceProject({
			"op.js": op,
			"read.js": READER,
			"main.js": main(statements),
		});
		requireBuild("build", build(target, pack));
		expectNodeOutput(target);
	});

	test("can't be read before the object is made", () => {
		const target = sourceProject({
			"op.js": `import { early } from "./read.js";
const own = () => { Op.A; return "made" };
const attempt = (read) => { try { return read() } catch (error) { return error.name } };
export const before = [attempt(own), early];
export const Op = { A: 1, B: attempt(own) };
export const after = [attempt(own), Op.B];
`,
			"read.js": `import { Op } from "./op.js";
export const read = () => Op.A;
export let early;
try { early = read() } catch (error) { early = error.name }
`,
			"main.js": `import { after, before } from "./op.js";
import { read } from "./read.js";
console.log(before.join(), after.join(), read());
`,
		});
		requireBuild("build", build(target, pack));
		expectNodeOutput(target);
	});

	test("are looked up again by their readers alone once an edit changes the object", () => {
		const looks = `import { Op } from "./op.js";\nconsole.log(Op.A);\n`;
		const target = sourceProject({
			"op.js": `${OP}export const Other = { A: 1 };\n`,
			"read.js": READER,
			"other.js": `import { Other } from "./op.js";
export const other = () => Other.A;
`,
			"writer.js": looks,
			"main.js": main(`import { other } from "./other.js";
import "./writer.js";
console.log(other());`),
		});
		const emittedElsewhere = (step: string) =>
			requireBuild(step, build(target, pack))
				.families.filter(({ action }) => action === "emitted")
				.map(({ id }) => id)
				.filter((id) => !id.startsWith("writer.js#"))
				.sort();
		requireBuild("build", build(target, pack));
		expectNodeOutput(target);

		save(target, { "writer.js": looks.replace("console", "Op.A = 11;\nconsole") });
		expect(emittedElsewhere("write")).toEqual(["op.js#own", "read.js#read"]);
		expectNodeOutput(target);
		expectControlBytes(target, pack);

		save(target, { "writer.js": looks });
		requireBuild("no write", build(target, pack));
		expectNodeOutput(target);
		expectControlBytes(target, pack);
	});

	test("follow an edit of the object in the modules that read them", () => {
		const target = sourceProject({ "op.js": OP, "read.js": READER, "main.js": main("") });
		requireBuild("build", build(target, pack));
		save(target, { "op.js": OP.replace("A: 1", "A: 12, C: 13") });
		requireBuild("edit", build(target, pack));
		expectNodeOutput(target);
		expectControlBytes(target, pack);
	});

	test("follow an edit that gives a changed object an array index", () => {
		const target = sourceProject({
			"op.js": OP,
			"read.js": READER,
			"main.js": main(CHANGES.assignment!),
		});
		requireBuild("build", build(target, pack));
		for (const op of [INDEXED_OP, OP]) {
			save(target, { "op.js": op });
			requireBuild("edit", build(target, pack));
			expectNodeOutput(target);
			expectControlBytes(target, pack);
		}
	});

	test("choose the same case of a switch as in Node, whatever kind of value it is on", () => {
		const target = sourceProject({ "main.js": INTEGER_SWITCHES });
		requireBuild("build", build(target, pack));
		expectNodeOutput(target);
	});
});
