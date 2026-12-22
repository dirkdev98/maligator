import { prepareLinuxPack, preparePack } from "../../bench/poc/pack/prepare.ts";
import { prepareRunner } from "../../bench/poc/runner/prepare.ts";
import type { PreparedRunner } from "../../bench/poc/runner/prepare.ts";
import { PACK_TARGETS } from "../driver/pack.ts";
import { nativeRustTarget } from "../toolchain.ts";

export interface Test262Product {
	readonly packJson: string;
	readonly packIdentity: string;
	readonly target: string;
	readonly packHit: boolean;
	readonly packMs: number;
	/** The shared executable portable images run on; absent for native products. */
	readonly runner?: PreparedRunner;
	readonly runnerMs?: number;
}

/**
 * Prepares the host's Test262 pack and, for portable images, its runner. Tests build
 * with `engine.eval: true`, so the pack carries the runtime compiler, whose private
 * realm needs realms.
 */
export function prepareTest262Product(
	backend: "compiled" | "native",
	onPreparing: () => void = () => {},
): Test262Product {
	const target = PACK_TARGETS.find(
		(supported) => supported === nativeRustTarget(process.platform, process.arch),
	);
	if (target === undefined)
		throw new Error(`No Test262 runtime pack for ${process.platform} ${process.arch}`);
	let preparing = false;
	const options = {
		test262: true,
		realmsEnabled: true,
		runtimeCompiler: true,
		onCommand() {
			if (preparing) return;
			preparing = true;
			onPreparing();
		},
	};
	const packStarted = performance.now();
	const prepared =
		target === "aarch64-apple-darwin"
			? preparePack(options)
			: prepareLinuxPack({ ...options, target });
	const packMs = performance.now() - packStarted;
	const product = {
		packJson: prepared.packJson,
		packIdentity: prepared.pack.identity,
		target,
		packHit: prepared.hit,
		packMs,
	};
	if (backend === "native") return product;
	const runnerStarted = performance.now();
	const runner = prepareRunner(prepared.packJson);
	return { ...product, runner, runnerMs: performance.now() - runnerStarted };
}
