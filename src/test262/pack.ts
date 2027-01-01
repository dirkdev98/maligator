import { PACK_TARGETS } from "../driver/pack.ts";
import { prepareLinuxPack, preparePack } from "../runtime-pack/prepare.ts";
import type { PreparePackOptions } from "../runtime-pack/prepare.ts";
import { prepareRunner } from "../runtime-pack/runner.ts";
import type { PreparedRunner } from "../runtime-pack/runner.ts";
import { nativeRustTarget } from "../toolchain.ts";
import { TEST262_PACK_OPTIONS } from "./pack-options.ts";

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

/** Prepares the host pack and, for portable tests, the executable that loads the images. */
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
		...TEST262_PACK_OPTIONS,
		onCommand() {
			if (preparing) return;
			preparing = true;
			onPreparing();
		},
	} satisfies PreparePackOptions;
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
