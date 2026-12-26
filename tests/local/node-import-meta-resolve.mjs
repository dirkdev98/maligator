import { escaped } from "./import-meta-resolve-escape.mjs";

const root = new URL("./", import.meta.url);
const clean = (value) =>
	String(value)
		.replaceAll(root.href, "<root>/")
		.replaceAll(decodeURIComponent(root.pathname), "<root>/");
const show = (label, run, missingPackage) => {
	try {
		console.log(label, clean(run()));
	} catch (error) {
		if (missingPackage !== undefined) {
			const namedPackage = /Cannot find package ['"]([^'"]+)['"]/.exec(
				error.message,
			)?.[1];
			console.log(
				label,
				"throws",
				error.name,
				error.code,
				namedPackage === missingPackage,
				namedPackage,
			);
		} else console.log(label, "throws", error.name, error.code, clean(error.message));
	}
};

show("literal relative", () => import.meta.resolve("./import-meta-resolve-escape.mjs"));
show("literal missing", () => import.meta.resolve("./missing-file.js"));
show("literal parent", () => import.meta.resolve("../fixtures/none/"));
show("literal builtin", () => import.meta.resolve("fs"));
show("literal node:", () => import.meta.resolve("node:path"));
show("literal url", () => import.meta.resolve("https://example.com/a/../b?q#h"));
show("literal package", () => import.meta.resolve("fixture-package"));
show("conditional import", () => import.meta.resolve("#entry"));
show("literal import pattern", () => import.meta.resolve("#asset/flower.data"));
show("literal linked query", () =>
	import.meta.resolve("./node_modules-link.mjs?one#two"),
);
show("literal unknown package", () =>
	import.meta.resolve("no-such-package-anywhere/sub"),
);

const dynamic = (specifier) => import.meta.resolve(specifier);
show("dynamic relative", () => dynamic("./a b.js"));
show("dynamic package import", () => dynamic("#package"));
show("dynamic import pattern", () => dynamic("#asset/tree.data"));
show("dynamic blocked pattern", () => dynamic("#asset/private/tree"));
show("dynamic ordinary pattern", () => dynamic("#asset/missing.mjs"));
show("dynamic linked query", () =>
	dynamic("./node_modules/fixture-package/entry.mjs?q#f"),
);
show("dynamic builtin", () => dynamic("fs/promises"));
show("dynamic prefix-only builtin", () => dynamic("test"), "test");
show("dynamic imported", () => dynamic("./import-meta-resolve-escape.mjs"));
show("dynamic unknown scoped", () => dynamic("@scope/nothing/deep"), "@scope/nothing");
show("dynamic coercion", () => dynamic({ toString: () => "node:os" }));
show("function", () =>
	[typeof import.meta.resolve, import.meta.resolve.name, import.meta.resolve.length].join(
		" ",
	),
);
show("escaped", escaped);
