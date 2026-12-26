import * as path from "node:path";
import { mergeConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";
import type { TestSpecification } from "vitest/node";
import config from "../vitest.config.ts";
import { DRIVER_ALLOCATION_TEST } from "./test-suite-driver-cases.ts";

class AllocationFirst extends BaseSequencer {
	override async sort(
		files: Array<TestSpecification>,
	): Promise<Array<TestSpecification>> {
		const sorted = await super.sort(files);
		const allocation = sorted.findIndex(
			(file) =>
				path.relative(this.ctx.config.root, file.moduleId) === DRIVER_ALLOCATION_TEST,
		);
		// Run the slowest file beside the others instead of waiting for a worker to free up.
		return allocation < 1
			? sorted
			: [
					sorted[allocation]!,
					...sorted.slice(0, allocation),
					...sorted.slice(allocation + 1),
				];
	}
}

// oxlint-disable-next-line import/no-default-export -- Vitest loads the configuration from the default export.
export default mergeConfig(config, {
	test: { sequence: { sequencer: AllocationFirst } },
});
