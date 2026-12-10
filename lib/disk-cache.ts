// A small on-disk cache for answers that don't change for the same input: a store's policy page, the
// AI's reading of a policy text, and the AI's check of a listing. Saves paying for the same answer
// after a server restart. One JSON file per answer in data/cache/<kind>/ (gitignored).
//
// The key is everything the answer depends on (model, prompt, input text), hashed, so a new prompt,
// model or listing never gets an old answer. Only the AI's raw answer is saved: the quote checks and
// every decision still run in code on each use.
//
// Off when DISK_CACHE=0. The evals turn it off, since they measure fresh answers run after run.
// CACHE_DIR moves it (tests use a temporary folder).

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const on = () => process.env.DISK_CACHE !== "0";
const dir = () => process.env.CACHE_DIR ?? path.join(process.cwd(), "data", "cache");

export const cacheKey = (key: unknown) => createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 32);

const file = (kind: string, key: unknown) => path.join(dir(), kind, `${cacheKey(key)}.json`);

// The saved value, or undefined if there is none, it is older than maxAgeMs, or the cache is off.
export async function diskGet<T>(kind: string, key: unknown, maxAgeMs = Infinity, now = Date.now()): Promise<T | undefined> {
  if (!on()) return undefined;
  try {
    const saved = JSON.parse(await readFile(file(kind, key), "utf8")) as { at: number; value: T };
    return now - saved.at <= maxAgeMs ? saved.value : undefined;
  } catch {
    return undefined; // not saved yet, or unreadable: ask again
  }
}

// Saves a value. Written to a temporary file first, so a crash never leaves half a file behind.
export async function diskSet<T>(kind: string, key: unknown, value: T, now = Date.now()): Promise<void> {
  if (!on()) return;
  const target = file(kind, key);
  try {
    await mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ at: now, value }));
    await rename(tmp, target);
  } catch {
    // a full or read-only disk only costs a repeat call later
  }
}
