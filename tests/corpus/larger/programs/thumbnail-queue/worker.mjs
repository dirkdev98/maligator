import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";

const input = z.object({
  image: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  sizes: z.array(z.number().int().positive()).min(1),
});

export function resizePlan(request) {
  const validated = input.safeParse(request);
  if (!validated.success) return { error: "invalid image dimensions or sizes" };
  const { image, width, height, sizes } = validated.data;
  const outputs = [];
  for (const bound of [...new Set(sizes)].sort((a, b) => a - b)) {
    const factor = Math.min(1, bound / Math.max(width, height));
    const target = {
      width: Math.max(1, Math.round(width * factor)),
      height: Math.max(1, Math.round(height * factor)),
    };
    if (!outputs.some((size) => size.width === target.width && size.height === target.height)) {
      outputs.push(target);
    }
  }
  return { image, outputs };
}

if (parentPort) {
  const result = resizePlan(workerData);
  parentPort.postMessage(result);
  parentPort.close();
}
