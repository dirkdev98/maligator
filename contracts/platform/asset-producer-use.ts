const WATCHABLE_MODES = ["build", "watch", "existing"] as const;

/** Accepted producer modes for each command. */
export const ASSET_PRODUCER_MODES = {
	build: ["build", "existing"],
	run: WATCHABLE_MODES,
	test: WATCHABLE_MODES,
	dev: WATCHABLE_MODES,
} as const;

export type ProducerCommand = keyof typeof ASSET_PRODUCER_MODES;
export type EmbedProducerUse = {
	readonly [Command in ProducerCommand]?: (typeof ASSET_PRODUCER_MODES)[Command][number];
};
