import { describe, expect, it } from "vitest";
import { CoreFunctionBuilder } from "../src/compiler/core/core-builder.ts";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import { privacyIndex } from "../src/compiler/core/core-generator-fusion.ts";
import {
	analysisProgram,
	appendLeaf,
	programAnalysisContext,
} from "./helpers/core-program-analysis.ts";

function privacyFixture() {
	const program = analysisProgram();
	const owner = appendLeaf(program);
	const firstTarget = appendLeaf(program).function;
	const secondTarget = appendLeaf(program).function;
	const base = programAnalysisContext();
	const context = {
		...base,
		data: { ...base.data, initializedModuleGlobalSlots: [0] },
	};
	const cell = `captured:${owner.function}:0`;
	function consumer() {
		const builder = new CoreFunctionBuilder(program);
		const entry = builder.createBlock();
		const [value] = builder.appendInstruction(entry, "createFunction", [], {
			attributes: { functionIndex: firstTarget },
		});
		builder.appendInstruction(entry, "loadCaptured", [], {
			attributes: { functionIndex: owner.function, index: 0 },
		});
		builder.appendInstruction(entry, "storeCaptured", [value!], {
			attributes: { functionIndex: owner.function, index: 0 },
		});
		builder.setTerminator(entry, { kind: "return", value: value! });
		const [create, load, store] = builder.bodyInstructionIds(entry);
		const { function: id } = builder.finish(entry);
		return { id, create: create!, load: load!, store: store!, value: value! };
	}
	function index() {
		return privacyIndex(program, context);
	}
	function expectRebuild() {
		const incremental = index();
		const full = privacyIndex(program, { ...context });
		expect(incremental.privateCells).toEqual(full.privateCells);
		expect(incremental.creations).toEqual(full.creations);
		expect(incremental.loads).toEqual(full.loads);
		expect(incremental.stores).toEqual(full.stores);
		return incremental;
	}
	return {
		program,
		owner,
		firstTarget,
		secondTarget,
		cell,
		consumer,
		index,
		expectRebuild,
	};
}

describe("Core fusion privacy index", () => {
	it("moves changed creations and cell accesses to the current buckets", () => {
		const { program, firstTarget, secondTarget, cell, consumer, index, expectRebuild } =
			privacyFixture();
		const first = consumer();
		const other = consumer();
		expect(
			index()
				.creations.get(firstTarget)
				?.map((item) => item.function),
		).toEqual([first.id, other.id]);
		const editor = CoreEditor.open(program, first.id);
		editor.replaceInstruction(first.create, "createFunction", [], {
			attributes: { functionIndex: secondTarget },
		});
		editor.replaceInstruction(first.load, "loadGlobal", [], { attributes: { index: 0 } });
		editor.replaceInstruction(first.store, "storeGlobal", [first.value], {
			attributes: { index: 0 },
		});
		editor.commit();
		const updated = expectRebuild();
		expect(updated.creations.get(secondTarget)?.[0]?.function).toBe(first.id);
		expect(updated.loads.get(cell)?.map((alias) => alias.function)).toEqual([other.id]);
		expect(updated.stores.get("global:0")?.[0]?.function).toBe(first.id);
	});

	it("removes a deleted reader while retaining a writer to the same cell", () => {
		const { program, cell, consumer, index, expectRebuild } = privacyFixture();
		const { id, load } = consumer();
		expect(index().loads.get(cell)).toHaveLength(1);
		const editor = CoreEditor.open(program, id);
		editor.removeInstruction(load);
		editor.commit();
		const updated = expectRebuild();
		expect(updated.loads.has(cell)).toBe(false);
		expect(updated.stores.get(cell)).toHaveLength(1);
	});

	it("reindexes accesses when a metadata edit changes captured cell privacy", () => {
		const { program, owner, cell, consumer, index, expectRebuild } = privacyFixture();
		consumer();
		expect(index().privateCells.has(cell)).toBe(true);
		const alias = CoreEditor.open(program, owner.function);
		alias.configureFunction({ metadata: { mappedArgumentSlots: [0] } });
		expect(index().privateCells.has(cell)).toBe(false);
		alias.commit();
		const hidden = expectRebuild();
		expect(hidden.loads.has(cell)).toBe(false);
		expect(hidden.stores.has(cell)).toBe(false);
		index();

		const restore = CoreEditor.open(program, owner.function);
		restore.configureFunction({ metadata: { mappedArgumentSlots: [] } });
		restore.commit();
		const visible = expectRebuild();
		expect(visible.loads.get(cell)).toHaveLength(1);
		expect(visible.stores.get(cell)).toHaveLength(1);
	});

	it("drops global cell accesses when the context publishes the module binding", () => {
		const { program, consumer, index, expectRebuild } = privacyFixture();
		const { id, load } = consumer();
		const editor = CoreEditor.open(program, id);
		editor.replaceInstruction(load, "loadGlobal", [], { attributes: { index: 0 } });
		editor.commit();
		const original = index();
		expect(original.loads.get("global:0")).toHaveLength(1);
		const linked = privacyIndex(program, {
			...original.context,
			data: {
				...original.context.data,
				moduleLinks: {
					imports: [],
					interfaces: [],
					exports: [{ kind: "binding", module: "/entry.js", name: "shared", slot: 0 }],
				},
			},
		});
		expect(linked.privateCells.has("global:0")).toBe(false);
		expect(linked.loads.has("global:0")).toBe(false);
		expect(expectRebuild().loads.get("global:0")).toHaveLength(1);
	});

	it("invalidates proofs when a body edit leaves all indexed references intact", () => {
		const { program, owner, firstTarget, consumer, index, expectRebuild } =
			privacyFixture();
		consumer();
		const targets = {};
		const initial = index();
		initial.proofs.set(targets, new Map([[firstTarget, true]]));
		const creations = new Map(initial.creations);
		const editor = CoreEditor.open(program, owner.function);
		editor.replaceInstruction(owner.valueInstruction, "createNumber", [], {
			attributes: { value: 1 },
		});
		editor.commit();
		const updated = expectRebuild();
		expect(updated.creations).toEqual(creations);
		expect(updated.proofs.get(targets)).toBeUndefined();
	});
});
