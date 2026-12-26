import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { compareImages } from "../bench/poc/placement/compare.ts";
import {
	compile,
	developmentLink,
	familyChanges,
	familyObjects,
	nopFiller,
} from "../bench/poc/placement/development.ts";
import type { CompiledProgram } from "../bench/poc/placement/development.ts";
import { editLeaf, leafSymbol, writeFixture } from "../bench/poc/placement/fixture.ts";
import type { FixtureOptions, LeafShape } from "../bench/poc/placement/fixture.ts";
import { matchesOracle, oracle } from "../bench/poc/scaling/harness.ts";
import { readMachO } from "../src/compiler/macho.ts";
import { blTarget } from "../src/driver/image/arm64.ts";
import { PatchDeclined, PublishedImage } from "../src/driver/image/image.ts";
import type { FamilyChange, PreparedPatch } from "../src/driver/image/image.ts";
import { findSection, readMetadata } from "../src/driver/image/macho.ts";
import type { Placement, TextMarker } from "../src/driver/image/placement.ts";
import { Trace } from "../src/driver/trace.ts";
import { identityOf } from "../src/store/store.ts";
import {
	patchesMachO,
	preparedPack,
	removeProjects,
	scratchRoot,
} from "./poc/support.ts";

const RESERVE = 1 << 20;
const GROUPED: Placement = { kind: "grouped", groupFamilies: 256, granule: 4096 };
/** Small groups, so a small program has several. */
const SMALL_GROUPS: Placement = { kind: "grouped", groupFamilies: 8, granule: 4096 };
/** Beyond the ±128 MiB a BL reaches. */
const FAR_BYTES = 130 * 2 ** 20;

function textSize(object: Uint8Array): number {
	return readMachO(object).sections.find((section) => section.name === "__text")!.size;
}

/** Writes a prepared patch over the image's file, as a watch session publishes it. */
function publish(image: PublishedImage, prepared: PreparedPatch): void {
	const staged = `${image.path}.next`;
	image.write(new Trace(), prepared, staged);
	renameSync(staged, image.path);
	image.commit(prepared, image.path, identityOf(image.path)!);
}

/** The word of `__TEXT,__text` at `address` in the executable `file`. */
function textWord(file: string, address: number): number {
	const bytes = readFileSync(file);
	const metadata = readMetadata(
		(offset, length) => bytes.subarray(offset, offset + length),
		bytes.length,
	);
	if (typeof metadata === "string") throw new Error(metadata);
	const text = findSection(metadata, "__TEXT", "__text")!;
	return bytes.readUInt32LE(text.fileOffset + address - text.address);
}

describe.skipIf(!patchesMachO)("development placement", () => {
	let pack: string;

	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	afterAll(removeProjects);

	/** Compiles the program at `entry` with its own store and returns it with its family objects. */
	function build(root: string, entry: string) {
		const program = compile(
			entry,
			path.join(root, "store"),
			pack,
			path.join(root, "compile"),
		);
		return { program, objects: familyObjects(program.archives) };
	}

	function link(
		root: string,
		name: string,
		program: CompiledProgram,
		placement: Placement,
		before: ReadonlyArray<TextMarker> = [],
	): PublishedImage {
		const output = path.join(root, name, "app");
		const { digest } = developmentLink(program, {
			pack,
			placement,
			reserve: RESERVE,
			output,
			before,
		});
		return PublishedImage.open(output, digest);
	}

	test("growth within a group's slack repacks the group into a fresh link's layout", () => {
		const root = scratchRoot();
		const fixture: FixtureOptions = {
			modules: 3,
			leaves: 8,
			shape: { heavy: 3, light: 2, seed: 0 },
		};
		const source = path.join(root, "src");
		const entry = writeFixture(source, fixture);
		const base = build(root, entry);
		const image = link(root, "base", base.program, SMALL_GROUPS);
		let module = 0;
		let leaf = 0;
		while (image.group(leafSymbol(module, leaf))!.slack < 64) {
			leaf = (leaf + 1) % fixture.leaves;
			if (leaf === 0) module++;
		}
		const symbol = leafSymbol(module, leaf);
		editLeaf(source, fixture, module, leaf, { ...fixture.shape, light: 4 });
		const edited = build(root, entry);
		const growth =
			textSize(edited.objects.get(symbol)!) - textSize(base.objects.get(symbol)!);
		expect(growth).toBeGreaterThan(0);
		expect(growth).toBeLessThanOrEqual(image.group(symbol)!.slack);

		const prepared = image.prepare({
			changes: familyChanges(base.objects, edited.objects),
		});
		expect(prepared.stats.outcome).toBe("shifted");
		publish(image, prepared);
		const fresh = link(root, "fresh", edited.program, SMALL_GROUPS);
		expect(compareImages(readFileSync(image.path), readFileSync(fresh.path)).match).toBe(
			"placement",
		);
		expect(matchesOracle(image.path, oracle(entry, [["7"], ["-3"]])).ok).toBe(true);
	});

	test("growing left until right moves keeps right's object and repoints its caller", () => {
		const root = scratchRoot();
		const source = path.join(root, "src");
		mkdirSync(source, { recursive: true });
		writeFileSync(path.join(source, "package.json"), '{ "type": "module" }\n');
		// `forward` precedes `left` in link order, so growing `left` moves `right` but
		// not the call that has to be repointed. A call in `right` keeps it from being copied.
		const writeLeft = (statements: number) =>
			writeFileSync(
				path.join(source, "lib.js"),
				"export function forward(n) {\n\treturn right(n);\n}\n" +
					`export function left(n) {\n\t${"n = n * 3 + 1; ".repeat(statements)}\n\treturn n % 1000003;\n}\n` +
					"export function right(n) {\n\treturn (n.valueOf() * 7 + 2) % 1000003;\n}\n",
			);
		writeLeft(1);
		const entry = path.join(source, "main.js");
		writeFileSync(
			entry,
			'import { forward, left } from "./lib.js";\nconst n = Number(process.argv[2]);\nconsole.log(left(n) + forward(n));\n',
		);
		const base = build(root, entry);
		const image = link(root, "session", base.program, GROUPED);
		const right = "_mal$lib_2ejs$right";
		const [call] = image.references(right);
		expect(call).toBeDefined();
		expect(image.group(right)!.slack, "room for left to grow").toBeGreaterThanOrEqual(16);
		const start = image.extent(right)!.start;
		const callWord = textWord(image.path, call!.address);

		let latest = base;
		for (let statements = 2; image.extent(right)!.start === start; statements++) {
			expect(statements, "right never moved").toBeLessThan(64);
			writeLeft(statements);
			const next = build(root, entry);
			publish(
				image,
				image.prepare({ changes: familyChanges(latest.objects, next.objects) }),
			);
			latest = next;
		}

		expect(latest.objects.get(right)).toEqual(base.objects.get(right));
		expect(image.references(right)).toEqual([call]);
		const moved = textWord(image.path, call!.address);
		expect(moved).not.toBe(callWord);
		expect(blTarget(moved, call!.address)).toBe(image.extent(right)!.start);
		const fresh = link(root, "fresh", latest.program, GROUPED);
		expect(compareImages(readFileSync(image.path), readFileSync(fresh.path)).match).toBe(
			"placement",
		);
		expect(matchesOracle(image.path, oracle(entry, [["7"]])).ok).toBe(true);
	});

	describe("with the reserve beyond branch reach of the program", () => {
		const fixture: FixtureOptions = {
			modules: 6,
			leaves: 8,
			shape: { heavy: 3, light: 2, seed: 0 },
		};
		let root: string;
		let source: string;
		let entry: string;
		let base: ReturnType<typeof build>;
		let filler: TextMarker;

		beforeAll(() => {
			root = scratchRoot();
			source = path.join(root, "src");
			entry = writeFixture(source, fixture);
			base = build(root, entry);
			filler = nopFiller(pack, FAR_BYTES);
		}, 30 * 60_000);

		/** Rebuilds with leaf `leaf` of `module` grown by `heavy` heavy statements. */
		function grow(
			module: number,
			leaf: number,
			heavy: number,
		): ReadonlyArray<FamilyChange> {
			const shape: LeafShape = { ...fixture.shape, heavy: fixture.shape.heavy + heavy };
			editLeaf(source, fixture, module, leaf, shape);
			try {
				return familyChanges(base.objects, build(root, entry).objects);
			} finally {
				editLeaf(source, fixture, module, leaf, fixture.shape);
			}
		}

		test("a family that overflows its group moves into another group's slack", () => {
			const image = link(root, "grouped", base.program, SMALL_GROUPS, [filler]);
			const slacks = new Map<number, number>();
			for (const symbol of base.program.order) {
				const group = image.group(symbol);
				if (group) slacks.set(group.start, group.slack);
			}
			// The leaf with the least slack, grown just past it, needs the least room elsewhere.
			const candidates = [];
			for (let module = 0; module < fixture.modules; module++) {
				for (let leaf = 0; leaf < fixture.leaves; leaf++) {
					const symbol = leafSymbol(module, leaf);
					candidates.push({ module, leaf, symbol, group: image.group(symbol)! });
				}
			}
			candidates.sort((left, right) => left.group.slack - right.group.slack);
			const target = candidates[0]!;
			let changes: ReadonlyArray<FamilyChange> = [];
			for (let heavy = 1; ; heavy++) {
				changes = grow(target.module, target.leaf, heavy);
				const change = changes.find((entry) => entry.symbol === target.symbol)!;
				if (textSize(change.next) - textSize(change.previous) > target.group.slack) break;
			}
			const size = textSize(
				changes.find((entry) => entry.symbol === target.symbol)!.next,
			);
			expect(
				[...slacks].some(
					([start, slack]) => start !== target.group.start && slack >= size,
				),
				"another group has room for the grown leaf",
			).toBe(true);

			const prepared = image.prepare({ changes });
			expect(prepared.stats.moved).toEqual([target.symbol]);
			publish(image, prepared);
			const placed = image.group(target.symbol);
			expect(placed).toBeDefined();
			expect(placed!.start).not.toBe(target.group.start);
		});

		test("compact placement links again when only the reserve could hold the family", () => {
			const image = link(root, "compact", base.program, { kind: "compact" }, [filler]);
			const changes = grow(2, 4, 1);
			let rejection: unknown;
			try {
				image.prepare({ changes });
			} catch (error) {
				rejection = error;
			}
			expect(rejection).toBeInstanceOf(PatchDeclined);
			expect(rejection).toHaveProperty("message", expect.stringMatching(/branch reach/));
		});
	});
});
