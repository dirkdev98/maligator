// Generated from src/platform/catalog.ts; edit the catalog and regenerate.
/**
 * Runtime lifecycle notifications for supervised applications. Module evaluation and
 * application readiness are separate events; readiness means the application has
 * finished its own startup work.
 */
declare module "maligator:application" {
	/**
	 * Call once your application is accepting work. Returns true under maligator dev and
	 * false in a standalone application or worker. Repeated calls are harmless.
	 *
	 * @example
	 * import { ready } from "maligator:application";
	 * import { createServer } from "node:http";
	 *
	 * createServer((_request, response) => response.end("hello")).listen(3000, () => ready());
	 *
	 * @see https://maligator.ddv.tools/api/application#ready
	 */
	export const ready: () => boolean;
}
