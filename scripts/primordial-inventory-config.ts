import { resolveBuildConfig } from "../src/build-config.ts";
export const primordialInventoryModes = [
	"minimal",
	"full",
	"mutable",
	"node",
	"web",
	"diagnostic",
	"no-eval",
	"no-realms",
	"no-regexp",
	"no-temporal",
	"no-intl",
];

export function primordialInventoryConfig(mode: string) {
	if (!primordialInventoryModes.includes(mode))
		throw new Error(`Unknown inventory mode ${mode}`);
	const enabled = !["minimal", "node", "web"].includes(mode);
	return resolveBuildConfig({
		engine: {
			primordials: mode === "mutable" ? "mutable" : "locked",
			// Runtime eval needs the RegExp engine, so the no-regexp inventory has no eval.
			eval: enabled && mode !== "no-eval" && mode !== "no-regexp",
			realms: enabled && mode !== "no-realms",
			regexp: enabled && mode !== "no-regexp",
			temporal: enabled && mode !== "no-temporal",
			intl: {
				enabled: enabled && mode !== "no-intl",
				languages: "all",
			},
		},
	});
}
