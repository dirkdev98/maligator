import type { GeneratedFile } from "../contracts/drift.ts";
import { NATIVE_NODE_MODULES } from "../contracts/runtime/host-modules.ts";
import { nodeSurface } from "../contracts/runtime/node-surface.ts";
import type { NodeShape } from "../contracts/runtime/node-surface.ts";

const HIDDEN = "MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE";
const READ_ONLY = "MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE";

/** Exports that Node defines with other flags than an assignment gives them. */
const EXPORT_FLAGS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	"node:console": {
		_ignoreErrors: HIDDEN,
		_stderrErrorHandler: HIDDEN,
		_stdoutErrorHandler: HIDDEN,
	},
	"node:crypto": {
		fips: "MAL_PROPERTY_WRITABLE",
		prng: HIDDEN,
		pseudoRandomBytes: HIDDEN,
		rng: HIDDEN,
	},
	"node:module": {
		_readPackage: HIDDEN,
		_stat: HIDDEN,
		wrap: "MAL_PROPERTY_WRITABLE",
	},
	"node:zlib": Object.fromEntries(
		[
			"ZipBuffer",
			"ZipEntry",
			"ZipFile",
			"createZipArchive",
			"createZipArchiveSync",
			"getMaxZipContentSize",
			"setMaxZipContentSize",
			"zipFiles",
		].map((name) => [name, READ_ONLY]),
	),
};

function cMember(
	owner: string,
	key: string,
	shape: NodeShape,
	alias: string | undefined,
	id: string,
): string | undefined {
	const value = cValue(owner, key, shape, alias, id);
	const flags = owner ? undefined : EXPORT_FLAGS[id]?.[key];
	return value && flags ? `${value.slice(0, -1)}, .flags = ${flags}}` : value;
}

function cValue(
	owner: string,
	key: string,
	shape: NodeShape,
	alias: string | undefined,
	id: string,
): string | undefined {
	const property = JSON.stringify(key);
	const parent = owner ? JSON.stringify(owner) : "nullptr";
	if (alias !== undefined)
		return `{${parent}, ${property}, MAL_NODE_SURFACE_ALIAS, ${JSON.stringify(alias)}}`;
	if (shape[0] === "class" || shape[0] === "function") {
		const qualified = [id.slice(5), owner, key].filter(Boolean).join(".");
		return `{${parent}, ${property}, MAL_NODE_SURFACE_FUNCTION, ${JSON.stringify(shape[1])}, ${shape[2]}, .message = ${JSON.stringify(`The ${qualified}() method is not implemented`)}}`;
	}
	if (shape[0] !== "constant") return undefined;
	const value = shape[1];
	if (value === null) return `{${parent}, ${property}, MAL_NODE_SURFACE_NULL}`;
	if (typeof value === "string")
		return `{${parent}, ${property}, MAL_NODE_SURFACE_STRING, ${JSON.stringify(value)}}`;
	const kind = typeof value === "boolean" ? "BOOLEAN" : "NUMBER";
	return `{${parent}, ${property}, MAL_NODE_SURFACE_${kind}, .number = ${Number(value)}}`;
}

function resolvedShape(
	shape: NodeShape | null,
	named: NodeShape | null | undefined,
): NodeShape | null {
	return shape?.[0] === "accessor" ? (named ?? shape[1] ?? shape) : shape;
}

export function nodeSurfaceNativeFiles(): Array<GeneratedFile> {
	const modules = NATIVE_NODE_MODULES.flatMap(({ id, installer }) => {
		if (id === "node:sys") return []; // `sys` publishes the `util` object.
		const surface = nodeSurface(id);
		const properties = new Map<
			string,
			{ darwin: NodeShape | null; linux: NodeShape | null }
		>();
		for (const [[view, key], mac, , linux = mac] of surface)
			if (view === "named" && key !== "default")
				properties.set(key!, { darwin: mac, linux });
		const shared: Array<string> = [];
		const darwin: Array<string> = [];
		const linux: Array<string> = [];
		const missingNamed = surface.filter(
			([[view, key]]) =>
				view === "named" &&
				key !== "default" &&
				!surface.some(
					([[view, name, child]]) =>
						view === "commonjs" && name === key && child === undefined,
				),
		);
		const members = [
			...surface,
			...missingNamed.map(
				([[, key], ...data]) => [["commonjs", key] as const, ...data] as const,
			),
		];
		members.sort(([left], [right]) => left.length - right.length);
		for (const [[view, ...path], mac, implemented, other = mac, alias] of members) {
			if (
				view !== "commonjs" ||
				implemented ||
				path.length > 2 ||
				path[0] === "prototype"
			)
				continue;
			const owner = path.length === 2 ? path[0]! : "";
			const key = path.at(-1)!;
			const exported = owner ? undefined : properties.get(key);
			const macShape = resolvedShape(mac, exported?.darwin);
			const linuxShape = resolvedShape(other, exported?.linux);
			// These values come from the target's headers and runtime library.
			if (
				id === "node:constants" ||
				(id === "node:zlib" &&
					(macShape?.[0] === "constant" || macShape?.[0] === "nonfinite")) ||
				(owner === "constants" && (id === "node:os" || id.startsWith("node:fs")))
			)
				continue;
			const left = macShape ? cMember(owner, key, macShape, alias, id) : undefined;
			const right = linuxShape ? cMember(owner, key, linuxShape, alias, id) : undefined;
			if (left === right) {
				if (left !== undefined) shared.push(left);
			} else {
				if (left !== undefined) darwin.push(left);
				if (right !== undefined) linux.push(right);
			}
		}
		if (shared.length + darwin.length + linux.length === 0) return [];
		const token = installer.slice("mal_host_install_".length);
		const macro = (name: string, rows: Array<string>) =>
			`#define ${name}${rows.length ? ` \\\n    ${rows.join(", \\\n    ")},` : ""}`;
		const target = `MAL_NODE_SURFACE_TARGET_${token}`;
		return [
			...(darwin.length || linux.length
				? [
						"#ifdef __APPLE__",
						macro(target, darwin),
						"#else",
						macro(target, linux),
						"#endif",
					]
				: [macro(target, [])]),
			`${macro(`MAL_NODE_SURFACE_${token}`, shared)} ${shared.length ? "\\\n    " : ""}${target}`,
		];
	});
	const zlibConstants = nodeSurface("node:zlib").flatMap(([path, shape]) =>
		path[0] === "commonjs" &&
		path.length === 2 &&
		(shape?.[0] === "constant" || shape?.[0] === "nonfinite")
			? [JSON.stringify(path[1])]
			: [],
	);
	return [
		{
			path: "runtime/src/generated/node_builtin_surface.inc",
			contents: [
				"/* Generated by scripts/generate-node-builtin-modules.ts. */",
				...modules,
				`#define MAL_NODE_ZLIB_ROOT_CONSTANTS { \\\n    ${zlibConstants.join(", \\\n    ")} \\\n}`,
				"",
			].join("\n"),
		},
	];
}
