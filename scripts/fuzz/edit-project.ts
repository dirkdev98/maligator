import { sources } from "./program.ts";

type FileChange =
	| { file: string; source: string }
	| { file: string; remove: true }
	| { file: string; link: string };

export type EditStripper = "compact" | "custom" | "suspending";

export interface ProjectEdit {
	name: string;
	change?: FileChange;
	conditions?: Array<string>;
	upgraded?: true;
	stripper?: EditStripper;
	damage?: "manifest" | "wire";
	duplicate?: boolean;
}

export const editEntrypoint = "case.mjs";
export const editTypedLeaf = "leaf.ts";

export function editProject(seed: number) {
	let state = seed + 0x9e3779b9;
	const draw = (size: number) => {
		state = (state + 0x6d2b79f5) | 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
		return ((value ^ (value >>> 14)) >>> 0) % size;
	};
	const plain = (value: number) => `export default ${value};\n`;
	const initial = draw(17) + 1;
	const increment = draw(23) + 1;
	const x = draw(29) + 1;
	const next = x + draw(7) + 1;
	const packagePath = "node_modules/choices";
	const packageEntry = `${packagePath}/package.json`;
	const exports = (target: string) =>
		JSON.stringify({
			type: "module",
			exports: {
				".": { preview: "./preview.js", import: target, default: "./default.js" },
				"./suspension": "./suspension.js",
			},
		});
	const baseChoice = plain(x);
	const suspension = `${packagePath}/suspension.js`;
	const body = (value: number) =>
		`export function leaf(value: number): number { return value + ${value}; }\n`;
	const binding = (writer: boolean) => `export let current = ${initial};
export function update() { ${writer ? `current += ${increment};` : ""} }
`;
	const closure = (capture: boolean) =>
		`export function calculate(value) {
	${capture ? `const read = () => value + ${increment}; return read();` : `return value + ${increment};`}
}
export function attemptMutation() { Array.prototype.push = () => 0; }
`;
	const builtin = "builtin.mjs";
	const baseBuiltin = 'export function readBuiltin() { return "absent"; }\n';
	const sideImport = "observe-import.mjs";
	const withImport = 'import extra from "./extra.mjs";\nexport default extra;\n';
	const withoutImport = plain(0);
	const relativeTarget = "shadow.mjs";

	const initialFiles = sources({
		source: `import { choice, linked, shadow } from "./resolve-imports.mjs";
import "choices/suspension";
import extra from "./observe-import.mjs";
import { leaf } from "./${editTypedLeaf}";
import { current, update } from "./state.mjs";
import { calculate } from "./calculate.mjs";
import { readBuiltin } from "./builtin.mjs";
import bridge from "./bridge.cjs";
const before = current;
update();
console.log(JSON.stringify([choice, linked, shadow, extra, leaf(bridge(current)), before, calculate(current), readBuiltin()]));
`,
		files: {
			"package.json": '{"type":"module"}\n',
			[editTypedLeaf]: body(x),
			"resolve-imports.mjs": `export { default as choice } from "choices";
export { default as linked } from "linked";
export { default as shadow } from "./shadow";
`,
			"state.mjs": binding(false),
			"calculate.mjs": closure(true),
			"bridge.cjs": `module.exports = value => value + ${increment};\n`,
			[builtin]: baseBuiltin,
			[sideImport]: withoutImport,
			"extra.mjs": plain(next),
			[relativeTarget]: plain(x),
			[packageEntry]: exports("./default.js"),
			[`${packagePath}/default.js`]: baseChoice,
			[suspension]: "",
			[`${packagePath}/preview.js`]: plain(next + 1),
			[`${packagePath}/alternate.js`]: plain(next + 2),
			"links/first/package.json": '{"type":"module","exports":"./index.js"}\n',
			"links/second/package.json": '{"type":"module","exports":"./index.js"}\n',
			"links/first/index.js": plain(x + 2),
			"links/second/index.js": plain(next + 3),
		},
	});
	const link = (target: string): FileChange => ({
		file: "node_modules/linked",
		link: `../links/${target}`,
	});
	const write = (name: string, file: string, source: string): ProjectEdit => ({
		name,
		change: { file, source },
	});
	const revisit = (kind: string, offset: number) =>
		write(`edit-leaf-with-${kind}`, editTypedLeaf, body(next + offset));
	const suspend = (kind: string, statement: string, offset: number) => [
		write(`add-${kind}`, suspension, `${statement}\n`),
		revisit(kind, offset),
		write(`remove-${kind}`, suspension, ""),
	];
	const blocks: Array<Array<ProjectEdit>> = [
		[write("independent-body", editTypedLeaf, body(next))],
		[
			write("add-import", sideImport, withImport),
			write("remove-import", sideImport, withoutImport),
		],
		suspend("top-level-await", "await Promise.resolve(0);", 2),
		suspend("for-await", "for await (const item of [1]) {}", 3),
		suspend("await-using", "{ await using resource = null; }", 4),
		[
			write(
				"add-get-builtin-module",
				builtin,
				'export function readBuiltin() { return typeof process.getBuiltinModule("node:test").test; }\n',
			),
			revisit("get-builtin-module", 5),
			write("remove-get-builtin-module", builtin, baseBuiltin),
		],
		[
			write(
				"add-lazy-builtin-import",
				builtin,
				'export function readBuiltin() { return "present"; }\nimport("node:test").then(ns => console.log(typeof ns.test));\n',
			),
			revisit("lazy-builtin-import", 6),
			write("remove-lazy-builtin-import", builtin, baseBuiltin),
		],
		[write("introduce-shared-writer", "state.mjs", binding(true))],
		[
			write("remove-closure", "calculate.mjs", closure(false)),
			write(
				"shift-source-location",
				"calculate.mjs",
				"\n".repeat(draw(4) + 1) + closure(false),
			),
		],
		[
			{
				...write(
					"duplicate-declaration",
					relativeTarget,
					`${baseChoice}const local = 1; const local = 2;\n`,
				),
				duplicate: true,
			},
			{
				...write("remove-duplicate-declaration", relativeTarget, baseChoice),
				duplicate: false,
			},
		],
		[write("change-package-exports", packageEntry, exports("./alternate.js"))],
		[
			write("add-resolution-shadow", "shadow", plain(next + 4)),
			{ name: "remove-resolution-shadow", change: { file: "shadow", remove: true } },
		],
		[{ name: "retarget-symlink", change: link("second") }],
		[
			{ name: "change-resolution-conditions", conditions: ["preview"] },
			{ name: "restore-resolution-conditions", conditions: [] },
		],
		[
			write("round-trip-a", editTypedLeaf, body(x)),
			write("round-trip-b", editTypedLeaf, body(next + 1)),
			write("round-trip-restore-a", editTypedLeaf, body(x)),
		],
		[{ name: "upgrade-frontend", upgraded: true }],
	];
	for (let i = blocks.length - 1; i > 0; i--) {
		const j = draw(i + 1);
		[blocks[i], blocks[j]] = [blocks[j]!, blocks[i]!];
	}
	return {
		initialFiles,
		initialLink: link("first"),
		edits: [
			write("unchanged-save", editTypedLeaf, body(x)),
			{ name: "damage-cache-record", damage: draw(2) === 0 ? "wire" : "manifest" },
			...blocks.flat(),
			{ name: "use-custom-type-stripper", stripper: "custom" },
			{ name: "change-custom-type-stripper", stripper: "suspending" },
			{ name: "restore-compact-type-stripper", stripper: "compact" },
		] satisfies Array<ProjectEdit>,
	};
}
