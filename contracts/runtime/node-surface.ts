import { NODE_SURFACE } from "./node-surface.generated.ts";

export type NodeShape =
	| readonly [kind: "function" | "class", name: string, length: number]
	| readonly [kind: "constant", value: string | number | boolean | null]
	| readonly [kind: "nonfinite", value: "Infinity" | "-Infinity" | "NaN"]
	| readonly [kind: "accessor", value?: NodeShape]
	| readonly [kind: "object" | "symbol" | "undefined" | "runtime"];

export type NodeMember = readonly [
	location: readonly [view: "named" | "commonjs", ...properties: Array<string>],
	darwin: NodeShape | null,
	implemented: boolean,
	linux?: NodeShape | null,
	alias?: string,
];

export type NodeSurface = Readonly<Record<string, ReadonlyArray<NodeMember>>>;

const surface: NodeSurface = NODE_SURFACE;

export function nodeSurface(id: string): ReadonlyArray<NodeMember> {
	return surface[id] ?? [];
}

export function nodeSurfaceNames(id: string, platform?: string): Array<string> {
	return nodeSurface(id).flatMap(([path, darwin, , linux = darwin]) => {
		if (path[0] !== "named" || path[1] === "default") return [];
		if (
			(platform === "darwin" && darwin === null) ||
			(platform === "linux" && linux === null)
		)
			return [];
		return [path[1]!];
	});
}

export function nodeSurfaceStatus(
	id: string,
	member: NodeMember,
): "implemented" | "throwing" | "absent" {
	const [[view, ...path], mac, implemented, linux = mac, alias] = member;
	if (implemented || alias !== undefined) return "implemented";
	const declaration = mac ?? linux;
	const shape =
		declaration?.[0] === "accessor" ? (declaration[1] ?? declaration) : declaration;
	if (path.length > 2 || path[0] === "prototype") return "absent";
	if (shape?.[0] === "constant" || shape?.[0] === "nonfinite") return "implemented";
	if (shape?.[0] === "function" || shape?.[0] === "class") {
		if (
			view === "named" &&
			nodeSurface(id).some(
				([[view, name, child], , present, , alias]) =>
					view === "commonjs" &&
					name === path[0] &&
					child === undefined &&
					(present || alias !== undefined),
			)
		)
			return "implemented";
		return "throwing";
	}
	if (shape?.[0] === "accessor" && view === "commonjs" && path.length === 1) {
		const named = nodeSurface(id).find(
			([[view, name]]) => view === "named" && name === path[0],
		);
		if (named !== undefined) return nodeSurfaceStatus(id, named);
	}
	return "absent";
}
