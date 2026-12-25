import { proxy } from "./client.ts";
import { forwarders } from "./forwarders.ts";

/**
 * The handle of a declaration whose files `target` serves in this command. The module
 * of such a declaration imports this, so other programs link no HTTP client for it.
 */
export function watched<Asset extends object>(handle: Asset, target: string): Asset {
	forwarders.set(handle, proxy(target));
	return handle;
}
