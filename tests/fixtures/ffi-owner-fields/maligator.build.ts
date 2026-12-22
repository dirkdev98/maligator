// oxlint-disable-next-line import/no-default-export -- Configuration fixture.
export default {
	entry: "main.ts",
	engine: { eval: false, realms: true, primordials: "mutable" },

	ffi: { owner_fields: { contract: "owner.ffi.ts" } },
};
