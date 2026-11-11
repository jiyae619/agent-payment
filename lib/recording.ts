// Recording mode, for filming the demo video on a local server. Off unless RECORDING_MODE=1.
// Each AI answer and store search is saved to data/recording/ the first time it runs live; after
// that, the same input gets the saved answer back, waiting a fraction of the time the live call took
// (RECORDING_SPEED, default 0.4), so every take plays the same way and in the same order.
// Only those answers are replayed. Everything after them runs for real: quote verification, the
// shortlist, enforcement, the sealed approval and every PayPal sandbox call.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const DIR = path.join(process.cwd(), "data", "recording");

export function recordingOn(): boolean {
  return process.env.RECORDING_MODE === "1";
}

export async function recorded<T>(kind: string, key: unknown, live: () => Promise<T>): Promise<T> {
  if (!recordingOn()) return live();
  const id = createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 16);
  const file = path.join(DIR, `${kind}-${id}.json`);

  let saved: { ms: number; value: T } | null = null;
  try {
    saved = JSON.parse(await readFile(file, "utf8"));
  } catch {
    // not saved yet: run it live below
  }
  if (saved) {
    const speed = Number(process.env.RECORDING_SPEED ?? "0.4");
    await new Promise((r) => setTimeout(r, Math.round(saved.ms * (Number.isFinite(speed) ? speed : 0.4))));
    console.info(`[recording] replayed ${kind}-${id}`);
    return saved.value;
  }

  const start = Date.now();
  const value = await live();
  await mkdir(DIR, { recursive: true });
  await writeFile(file, JSON.stringify({ kind, key, ms: Date.now() - start, value }, null, 2));
  console.warn(`[recording] no saved ${kind} answer for this input, so it ran live and was saved as ${kind}-${id}`);
  return value;
}
