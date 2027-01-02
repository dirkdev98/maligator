import { rate } from "./getter-bridge.cjs";

export function snapshot() {
	return rate.amount;
}
