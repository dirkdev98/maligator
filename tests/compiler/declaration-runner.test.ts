import { beforeAll, describe, expect, test } from "vitest";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import { buildsNative, preparedPack } from "../poc/support.ts";
import { declarationRunner } from "./declaration-runner.ts";

const files = {
	"main.js": 'import { f } from "./answer.js"; console.log(f());',
	"answer.js": "export function f(){ return 1 }",
};

describe.skipIf(!buildsNative).each(["portable", "native"] as const)(
	"%s build",
	(product) => {
		let runner: ReturnType<typeof declarationRunner>;
		beforeAll(() => {
			runner = declarationRunner(product, preparedPack());
		}, 20 * 60_000);

		test("keeping every declaration prints the same output as an ordinary build", async () => {
			const ordinary = await runner.runOrdinary(files);
			expect(ordinary).toMatchObject({ status: 0, stdout: "1\n" });
			expect(await runner.runReplacing(files, (declaration) => declaration)).toEqual(
				ordinary,
			);
		});

		test("prints the result of the replacement declaration", async () => {
			const result = await runner.runReplacing(files, (declaration, { inputs, text }) => {
				if (inputs.id !== "answer.js" || declaration.name !== "f") return declaration;
				// A same-width edit in the original module preserves the family's coordinates.
				const revised = text.replace("return 1", "return 2");
				const { declarations } = lowerModuleDeclarations(
					inputs.id,
					inputs.role,
					revised,
					{
						digest: inputs.digest,
					},
				);
				const replacement = declarations.find(({ name }) => name === declaration.name);
				if (replacement === undefined)
					throw new Error("the revised module did not declare f");
				return replacement;
			});
			expect(result).toMatchObject({ status: 0, stdout: "2\n", replaced: 1 });
		});
	},
);
