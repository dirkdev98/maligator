import type { Handler } from "maligator:http";

/** What answers for the handle of each declaration whose watcher runs. */
export const forwarders = new WeakMap<object, Handler>();
