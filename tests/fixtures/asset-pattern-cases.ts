export interface AssetPatternCase {
	pattern: string;
	name: string | ReadonlyArray<number>;
	matches: boolean;
}

export const assetPatternCases: ReadonlyArray<AssetPatternCase> = [
	{ pattern: "?", name: "a", matches: true },
	{ pattern: "??", name: "a", matches: false },
	{ pattern: "?", name: "é", matches: true },
	{ pattern: "??", name: "é", matches: false },
	{ pattern: "?", name: "€", matches: true },
	{ pattern: "??", name: "€", matches: false },
	{ pattern: "?", name: "😀", matches: true },
	{ pattern: "??", name: "😀", matches: false },
	{ pattern: "?", name: "e\u0301", matches: false },
	{ pattern: "??", name: "e\u0301", matches: true },
	{ pattern: "x*?z", name: "xé€😀z", matches: true },
	{ pattern: "*??", name: "😀", matches: false },
	{ pattern: "😀*€", name: "😀é€", matches: true },
	{ pattern: "[é]", name: "[é]", matches: true },
	{ pattern: "[é]", name: "é", matches: false },
	{ pattern: "?", name: "\uD800", matches: true },
	{ pattern: "\uD800", name: "\uFFFD", matches: true },
	{ pattern: "?", name: [0xff], matches: true },
	{ pattern: "??", name: [0xe2, 0x82], matches: false },
	{ pattern: "\uFFFD", name: [0xff], matches: true },
];
