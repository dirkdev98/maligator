import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	compile,
	developmentLink,
	familyChanges,
	familyObjects,
} from "../bench/poc/placement/development.ts";
import type { CompiledProgram } from "../bench/poc/placement/development.ts";
import { editLeaf, leafSymbol, writeFixture } from "../bench/poc/placement/fixture.ts";
import type { FixtureOptions } from "../bench/poc/placement/fixture.ts";
import { matchesOracle, oracle } from "../bench/poc/scaling/harness.ts";
import { readMachO, relocationsOf, RelocationType } from "../src/compiler/macho.ts";
import { blTarget } from "../src/driver/image/arm64.ts";
import { PublishedImage } from "../src/driver/image/image.ts";
import type { FamilyChange } from "../src/driver/image/image.ts";
import { findSection, readMetadata } from "../src/driver/image/macho.ts";
import {
	BRANCH,
	branchEntryOffset,
	DIRECT_BRANCH,
	loadIndex,
	PAGE,
	persistIndex,
} from "../src/driver/image/relocations.ts";
import { Trace } from "../src/driver/trace.ts";
import { Store } from "../src/store/store.ts";
import {
	patchesMachO,
	preparedPack,
	removeProjects,
	scratchRoot,
} from "./poc/support.ts";

const FIXTURE: FixtureOptions = {
	modules: 3,
	leaves: 8,
	shape: { heavy: 3, light: 2, seed: 0 },
};
const MODULE = 1;
const LEAF = 4;
const SYMBOL = leafSymbol(MODULE, LEAF);
const RESERVE = 1 << 20;

interface Linked {
	readonly output: string;
	readonly digest: string;
}

describe.skipIf(!patchesMachO)("the relocation index of a development image", () => {
	let pack: string;
	let root: string;
	let program: CompiledProgram;
	let objects: Map<string, Uint8Array>;
	let compact: Linked;
	let grouped: Linked;
	let growth: ReadonlyArray<FamilyChange>;
	let expected: ReturnType<typeof oracle>;

	beforeAll(() => {
		pack = preparedPack();
		root = scratchRoot();
		const source = path.join(root, "src");
		const entry = writeFixture(source, FIXTURE);
		program = compile(entry, path.join(root, "store"), pack, path.join(root, "compile"));
		objects = familyObjects(program.archives);
		const link = (name: string, kind: "compact" | "grouped") => {
			const output = path.join(root, name, "app");
			const placement =
				kind === "compact" ? { kind } : { kind, groupFamilies: 256, granule: 4096 };
			return {
				output,
				digest: developmentLink(program, { pack, placement, reserve: RESERVE, output })
					.digest,
			};
		};
		compact = link("compact", "compact");
		grouped = link("grouped", "grouped");
		// A compact image has no free text after a family, so any growth moves it.
		editLeaf(source, FIXTURE, MODULE, LEAF, { ...FIXTURE.shape, light: 3 });
		const edited = compile(
			entry,
			path.join(root, "store"),
			pack,
			path.join(root, "compile"),
		);
		growth = familyChanges(objects, familyObjects(edited.archives));
		expected = oracle(entry, [["7"], ["-3"]]);
	}, 30 * 60_000);

	afterAll(removeProjects);

	test("lists each family's relocations as sites and the calls into it as references", () => {
		const image = PublishedImage.open(compact.output, compact.digest);
		expect(image.extent(SYMBOL)).toBeDefined();
		expect(image.references(SYMBOL).length).toBeGreaterThan(0);
		// Dead stripping leaves out families nothing calls.
		const linked = new Set(program.order.filter((symbol) => image.extent(symbol)));
		const callers = new Map<string, Array<{ source: string; address: number }>>();
		for (const symbol of linked) {
			const object = readMachO(objects.get(symbol)!);
			const text = object.sections.find((section) => section.name === "__text")!;
			const relocations = relocationsOf(object, text)
				.filter((relocation) => relocation.type !== RelocationType.pageoff12)
				.sort((left, right) => left.address - right.address);
			const sites = image.sites(symbol)!;
			expect(
				sites
					.map((site) => ({
						offset: site.offset,
						kind: site.kind,
						target: typeof site.target === "string" ? site.target : "fixed",
					}))
					.sort((left, right) => left.offset - right.offset),
				symbol,
			).toEqual(
				relocations.map((relocation) => ({
					offset: relocation.address,
					kind:
						relocation.type !== RelocationType.branch26
							? PAGE
							: relocation.addend === undefined
								? BRANCH
								: DIRECT_BRANCH,
					target: linked.has(relocation.symbol!) ? relocation.symbol : "fixed",
				})),
			);
			for (const relocation of relocations) {
				if (!linked.has(relocation.symbol!)) continue;
				const list = callers.get(relocation.symbol!) ?? [];
				list.push({
					source: symbol,
					address: image.extent(symbol)!.start + relocation.address,
				});
				callers.set(relocation.symbol!, list);
			}
		}
		for (const symbol of linked) {
			const byAddress = (left: { address: number }, right: { address: number }) =>
				left.address - right.address;
			expect(
				image
					.references(symbol)
					.map(({ source, address }) => ({ source, address }))
					.sort(byAddress),
				symbol,
			).toEqual((callers.get(symbol) ?? []).sort(byAddress));
		}
	});

	test.each(["computed", "emitted"] as const)(
		"a move rewrites calls into the moved family with a %s index",
		(kind) => {
			const image = PublishedImage.open(
				compact.output,
				compact.digest,
				kind === "emitted"
					? {
							text: () =>
								new Map(
									[...objects].map(([symbol, bytes]) => {
										const object = readMachO(bytes);
										const text = object.sections.find(
											(section) => section.name === "__text",
										)!;
										const sites = Uint32Array.from(
											relocationsOf(object, text)
												.filter(({ type }) => type !== RelocationType.pageoff12)
												.map(({ address }) => address >>> 2)
												.sort((left, right) => left - right),
										);
										return [
											symbol,
											[text.size, Buffer.from(sites.buffer).toString("base64")],
										];
									}),
								),
						}
					: {},
			);
			expect(image.indexSource.kind).toBe(kind);
			const before = image.extent(SYMBOL)!;
			const calls = image.references(SYMBOL);
			const prepared = image.prepare({ changes: growth });
			expect(prepared.stats.moved).toEqual([SYMBOL]);
			const staged = path.join(root, `moved-${kind}`, "app");
			mkdirSync(path.dirname(staged), { recursive: true });
			image.write(new Trace(), prepared, staged);
			const after = PublishedImage.open(staged, prepared.digest).extent(SYMBOL)!;

			const previous = readFileSync(compact.output);
			const next = readFileSync(staged);
			const metadata = readMetadata(
				(offset, length) => next.subarray(offset, offset + length),
				next.length,
			);
			if (typeof metadata === "string") throw new Error(metadata);
			const text = findSection(metadata, "__TEXT", "__text")!;
			const within = (address: number, extent: { start: number; size: number }) =>
				address >= extent.start && address < extent.start + extent.size;
			const changed: Array<number> = [];
			for (let address = text.address; address < text.address + text.size; address += 4) {
				if (within(address, before) || within(address, after)) continue;
				const at = text.fileOffset + address - text.address;
				if (previous.readUInt32LE(at) !== next.readUInt32LE(at)) changed.push(address);
			}
			expect(calls.length).toBeGreaterThan(0);
			expect(changed).toEqual(calls.map((call) => call.address).sort((l, r) => l - r));
			for (const call of calls) {
				const word = next.readUInt32LE(text.fileOffset + call.address - text.address);
				expect(blTarget(word, call.address)).toBe(
					after.start + branchEntryOffset(call.kind),
				);
			}
			expect(matchesOracle(staged, expected).ok).toBe(true);
		},
	);

	test("an open reads a stored index instead of decoding the image", () => {
		const store = new Store(path.join(root, "store-reuse"));
		const first = PublishedImage.open(compact.output, compact.digest, { store });
		expect(first.indexSource.kind).toBe("computed");
		expect(first.persistIndex(store)).toBeGreaterThan(0);
		const second = PublishedImage.open(compact.output, compact.digest, { store });
		expect(second.indexSource.kind).toBe("loaded");
		expect(second.references(SYMBOL)).toEqual(first.references(SYMBOL));
	});

	test("a damaged stored index is detected and decoded again", () => {
		const store = new Store(path.join(root, "store-damaged"));
		PublishedImage.open(compact.output, compact.digest, { store }).persistIndex(store);
		const { blob } = store.getRecord<{ blob: string }>(
			"relocation-index",
			compact.digest,
		)!;
		const file = store.blobPath(blob);
		const bytes = readFileSync(file);
		bytes[bytes.length >> 1]! ^= 0xff;
		writeFileSync(file, bytes);

		const image = PublishedImage.open(compact.output, compact.digest, { store });
		expect(image.indexSource.kind).toBe("recomputed");
		expect(image.references(SYMBOL)).toEqual(
			PublishedImage.open(compact.output, compact.digest).references(SYMBOL),
		);
	});

	test("an index stored for another executable is detected and decoded again", () => {
		const store = new Store(path.join(root, "store-foreign"));
		PublishedImage.open(compact.output, compact.digest, { store }).persistIndex(store);
		store.putRecord(
			"relocation-index",
			grouped.digest,
			store.getRecord("relocation-index", compact.digest),
		);

		const image = PublishedImage.open(grouped.output, grouped.digest, { store });
		expect(image.indexSource.kind).toBe("recomputed");
	});

	test("an index that misstates a family's relocations is caught by the patch and decoded again", () => {
		const store = new Store(path.join(root, "store-misstated"));
		PublishedImage.open(compact.output, compact.digest, { store }).persistIndex(store);
		const loaded = loadIndex(store, compact.digest);
		if (loaded === undefined || !("index" in loaded)) throw new Error("no stored index");
		const { index } = loaded;
		const family = index.byName.get(SYMBOL)!;
		index.apply(
			compact.digest,
			new Map(),
			new Map([[family, index.sites(family).slice(1)]]),
		);
		persistIndex(store, index);

		const image = PublishedImage.open(compact.output, compact.digest, { store });
		expect(image.indexSource.kind).toBe("loaded");
		const prepared = image.prepare({ changes: growth });
		expect(prepared.stats.indexRecomputed).toBe(true);
		const staged = path.join(root, "misstated", "app");
		mkdirSync(path.dirname(staged), { recursive: true });
		image.write(new Trace(), prepared, staged);
		expect(matchesOracle(staged, expected).ok).toBe(true);
	});
});
