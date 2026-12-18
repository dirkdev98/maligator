import { pinCacheArtifact } from "../../../src/cache-management.ts";
import {
	createProcessScratch,
	removeAtProcessEnd,
} from "../../../src/process-scratch.ts";

export function hold(context, root, artifact) {
	context.throwIfCancelled();
	if (!pinCacheArtifact(root, artifact)) throw new Error(`cannot pin ${artifact}`);
	removeAtProcessEnd(createProcessScratch(`${root}/work`));
}
