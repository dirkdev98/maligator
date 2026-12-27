import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import { familyInputs } from "../../src/compiler/facts.ts";
import { canonicalBytes } from "../../src/compiler/ir.ts";
import { emitPortableFamily } from "../../src/compiler/portable.ts";
import { sha256 } from "./program.ts";

/** The two that `0 / 0` leaves, the first on arm64 and the second on x64. */
const NANS = [0x7ff8_0000_0000_0000n, 0xfff8_0000_0000_0000n].map(
	(bits) => new Float64Array(BigUint64Array.of(bits).buffer),
);

/** `f`, as if the compiler had calculated `constant` where the source has 12.5. */
function withConstant(constant: Float64Array) {
	const module = analyzeModule(
		"main.js",
		"dependency",
		"export function f(x) { return +x * 12.5 }",
		{ digest: sha256 },
	);
	const { constants } = module.family("f");
	constants.set(constant, constants.indexOf(12.5));
	const summary = module.outline.families.find(({ name }) => name === "f")!;
	return { module, inputs: familyInputs(module.outline, summary, false)!.inputs };
}

test.each<[string, (family: ReturnType<typeof withConstant>) => Uint8Array]>([
	[
		"arm64 code",
		({ module, inputs }) =>
			emitFamily(module, "f", inputs, { arch: "arm64", minimumOs: "15.0", sdk: "15.0" })
				.object,
	],
	[
		"x64 code",
		({ module, inputs }) => emitFamily(module, "f", inputs, { arch: "x86-64" }).object,
	],
	[
		"a portable image",
		({ module, inputs }) => emitPortableFamily(module, "f", inputs).record,
	],
	["a family's identity", ({ module }) => canonicalBytes(module.family("f"))],
])("%s doesn't tell which NaN the compiler's host calculates", (_, encode) => {
	const [arm64, x64] = NANS.map((nan) => encode(withConstant(nan)));
	expect(x64).toEqual(arm64);
	expect(x64).not.toEqual(encode(withConstant(Float64Array.of(12.5))));
});
