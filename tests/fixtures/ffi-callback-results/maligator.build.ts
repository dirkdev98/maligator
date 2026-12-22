// oxlint-disable-next-line import/no-default-export -- configuration fixture
export default {
	entry: "main.ts",
	engine: { eval: false, realms: true, primordials: "mutable" },

	ffi: { results: { contract: "results.ffi.ts" } },
};
