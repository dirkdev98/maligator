import { describe, expect, it } from "vitest";
import { CoreFunctionBuilder } from "../src/compiler/core/core-builder.ts";
import { coreClosedCapturedValueSlots } from "../src/compiler/core/core-compilation.ts";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import {
	analysisProgram,
	appendLeaf,
	programAnalysisContext,
} from "./helpers/core-program-analysis.ts";

function capturedSlots() {
	const program = analysisProgram();
	const owner = appendLeaf(program).function;
	const context = programAnalysisContext();
	function reader(index: number) {
		const builder = new CoreFunctionBuilder(program);
		const entry = builder.createBlock();
		builder.appendInstruction(entry, "loadCaptured", [], {
			attributes: { functionIndex: owner, index },
		});
		const [result] = builder.appendInstruction(entry, "createUndefined", []);
		const load = builder.bodyInstructionIds(entry)[0]!;
		builder.setTerminator(entry, { kind: "return", value: result! });
		const { function: id } = builder.finish(entry);
		return { id, load };
	}
	function slots() {
		return coreClosedCapturedValueSlots(program, context);
	}
	function expectRebuild(indices: Array<number>) {
		const incremental = slots();
		const full = coreClosedCapturedValueSlots(program, {
			...context,
			data: { ...context.data, sourceImmutableCapturedSlots: [] },
		});
		expect(incremental).toEqual(full);
		expect(full).toEqual(indices.map((index) => ({ owner, index })));
	}
	return { program, owner, reader, slots, expectRebuild };
}

describe("Closed captured slots", () => {
	it("reflects a changed capture before and after the editor commits", () => {
		const { program, owner, reader, slots, expectRebuild } = capturedSlots();
		const { id, load } = reader(0);
		expect(slots()).toEqual([{ owner, index: 0 }]);
		const editor = CoreEditor.open(program, id);
		editor.replaceInstruction(load, "loadCaptured", [], {
			attributes: { functionIndex: owner, index: 1 },
		});
		expect(slots()).toEqual([{ owner, index: 1 }]);
		editor.commit();
		expectRebuild([1]);
	});

	it("drops a slot when its last reference is deleted", () => {
		const { program, reader, slots, expectRebuild } = capturedSlots();
		const { id, load } = reader(0);
		expect(slots()).toHaveLength(1);
		const editor = CoreEditor.open(program, id);
		editor.removeInstruction(load);
		editor.commit();
		expectRebuild([]);
	});

	it("excludes a captured slot after a mapped-arguments metadata edit", () => {
		const { program, owner, reader, slots, expectRebuild } = capturedSlots();
		reader(0);
		expect(slots()).toHaveLength(1);
		const editor = CoreEditor.open(program, owner);
		editor.configureFunction({ metadata: { mappedArgumentSlots: [0] } });
		editor.commit();
		expectRebuild([]);
	});

	it("keeps a shared slot in the order of its first remaining reader", () => {
		const { program, owner, reader, slots, expectRebuild } = capturedSlots();
		const { id, load } = reader(0);
		reader(1);
		reader(0);
		expect(slots()).toEqual([
			{ owner, index: 0 },
			{ owner, index: 1 },
		]);
		const editor = CoreEditor.open(program, id);
		editor.removeInstruction(load);
		editor.commit();
		expectRebuild([1, 0]);
	});

	it("uses only source-proven slots when the compilation context is open", () => {
		const { program, owner, reader, slots } = capturedSlots();
		reader(0);
		expect(slots()).toEqual([{ owner, index: 0 }]);
		const open = programAnalysisContext(false);
		const sourceImmutableCapturedSlots = [{ owner, index: 1 }];
		expect(
			coreClosedCapturedValueSlots(program, {
				...open,
				data: { ...open.data, sourceImmutableCapturedSlots },
			}),
		).toEqual(sourceImmutableCapturedSlots);
		expect(slots()).toEqual([{ owner, index: 0 }]);
	});
});
