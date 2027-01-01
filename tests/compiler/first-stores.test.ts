import { expect, test } from "vitest";
import { firstStoresOf } from "../../src/compiler/first-stores.ts";
import { indexPredecessors } from "../../src/compiler/ir.ts";
import { planUse } from "./program.ts";

/** How many fields the instance that `use` makes gets with it. */
function fieldsAtOnce(source: string): number {
	const { ir } = planUse({ "main.js": source });
	const { predecessorStart } = indexPredecessors(ir);
	const found = [...ir.op.keys()].flatMap(
		(index) => firstStoresOf(ir, index, predecessorStart) ?? [],
	);
	expect(found).toHaveLength(1);
	return found[0]!.fields.size;
}

test("an instance gets its fields at once when converting their values runs no code", () => {
	expect(
		fieldsAtOnce(`class Long {
				constructor(low, high, unsigned) {
					this.low = low | 0
					this.high = high | 0
					this.unsigned = !!unsigned
				}
			}
			export function use(a, b, unsigned) { return new Long(a << 1, b << 1, unsigned) }`),
	).toBe(3);
});
