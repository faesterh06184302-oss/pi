/**
 * Shared helpers for the standard pi API modules.
 *
 * Everything here writes files atomically (temp file + rename) and keeps
 * unknown fields intact, so the API modules can be reused by the RPC mode,
 * the SDK and the TUI without each re-implementing persistence.
 */

import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import lockfile from "proper-lockfile";
import { stripJsonComments } from "../../utils/json.ts";
import { stripBom } from "../../utils/text.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Write a file atomically: temp file in the same directory, fsync, rename. */
export function atomicWriteFile(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, content, "utf-8");
	try {
		const fd = openSync(tmp, "r+");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		// fsync is best-effort (unsupported on some filesystems).
	}
	renameSync(tmp, path);
}

/** Ensure the lock target exists before taking the lock (valid JSON for .json files). */
function ensureLockFile(path: string): void {
	if (!existsSync(path)) {
		try {
			writeFileSync(path, path.endsWith(".json") ? "{}\n" : "", { flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

/** Run `fn` while holding the same proper-lockfile lock pi uses for settings files. */
export function withFileLock<T>(path: string, fn: () => T): T {
	mkdirSync(dirname(path), { recursive: true });
	ensureLockFile(path);
	let release: (() => void) | undefined;
	try {
		release = lockfile.lockSync(path, { realpath: false });
		return fn();
	} finally {
		if (release) release();
	}
}

/** Async variant of {@link withFileLock} for callers that await inside the critical section. */
export async function withFileLockAsync<T>(path: string, fn: () => Promise<T>): Promise<T> {
	mkdirSync(dirname(path), { recursive: true });
	ensureLockFile(path);
	let release: (() => void) | undefined;
	try {
		release = await lockfile.lock(path, { realpath: false });
		return await fn();
	} finally {
		if (release) await release();
	}
}

/** Read a JSON or JSONC file; throws a descriptive error when it is malformed. */
export function readJsonFile(path: string): Record<string, unknown> | undefined {
	if (!existsSync(path)) return undefined;
	const text = stripBom(readFileSync(path, "utf-8"));
	if (!text.trim()) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripJsonComments(text));
	} catch (error) {
		throw new Error(`Failed to parse ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord(parsed)) throw new Error(`${path}: expected a JSON object`);
	return parsed;
}

/** Write JSON with 2-space indentation, atomically. */
export function writeJsonFile(path: string, value: unknown): void {
	atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Read the raw JSONC text of a file and return the object to edit plus original indentation. */
export function readJsonDocument(path: string): { document: Record<string, unknown>; indent: string | number } {
	if (!existsSync(path)) return { document: {}, indent: 2 };
	const raw = readFileSync(path, "utf-8");
	const match = raw.match(/\n(\s+)"/);
	const indent = match ? match[1] : 2;
	return { document: readJsonFile(path) ?? {}, indent };
}

/** Serialize keeping the file's detected indentation style. */
export function serializeJsonDocument(value: unknown, indent: string | number): string {
	return `${JSON.stringify(value, null, indent)}\n`;
}

/** Case-insensitive lookup key for provider/model ids. */
export function normalizeId(value: string): string {
	return value.trim();
}
