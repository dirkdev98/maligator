// oxlint-disable-next-line import/no-default-export -- configuration fixture
export default {
	entry: "main.ts",
	engine: { eval: false, realms: true },

	ffi: { waiting: { contract: "waiting.ffi.ts", link: "shared" } },
};
