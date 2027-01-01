import { expect, test } from "vitest";
import { keepFrameText } from "../../src/compiler/local-text.ts";
import { planUse } from "./program.ts";

test.each([
	["keeps text in the frame", "after the loop", "", "sink.text = text", true],
	["uses ordinary strings", "on every turn", "sink.text = text", "", false],
])("%s when it is published %s", (_, _publication, inside, outside, expected) => {
	const { ir } = planUse({
		"main.js": `export function use(count, read, sink) {
			let text = "";
			for (let i = 0; i < count; i++) {
				if ((i & 15) === 0) text += read(i);
				${inside}
			}
			${outside}
			return text;
		}`,
	});

	expect(keepFrameText(ir) !== undefined).toBe(expected);
});
