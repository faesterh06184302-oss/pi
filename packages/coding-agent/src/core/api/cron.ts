/**
 * Standard pi API: pi-cron scheduled jobs (thin file store).
 *
 * The scheduling logic and schema live in the vendored pi-cron package; this
 * module only reads and edits `<agentDir>/cron/jobs.json` under a file lock,
 * preserving unknown fields and the store's history/version.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../../config.ts";
import { atomicWriteFile, isRecord, withFileLockAsync } from "./common.ts";

export interface CronApiOptions {
	agentDir?: string;
}

export interface CronDaemonStatus {
	pid?: number;
	running: boolean;
}

export interface CronJob {
	id: string;
	name: string;
	enabled: boolean;
	kind: string;
	schedule?: string;
	runAt?: string;
	timezone?: string;
	cwd?: string;
	exec?: boolean;
	once?: boolean;
	promptFile?: string;
	nextRunAt?: string;
	lastRunAt?: string;
	lastExitCode?: number;
	lastRunLog?: string;
	running?: boolean;
	createdAt?: string;
	updatedAt?: string;
	[key: string]: unknown;
}

export interface CronJobsResult {
	jobs: CronJob[];
	daemon: CronDaemonStatus;
}

function cronPaths(options: CronApiOptions = {}): {
	cronDir: string;
	jobsPath: string;
	runtimePath: string;
	pidPath: string;
} {
	const agentDir = options.agentDir ?? getAgentDir();
	const cronDir = join(agentDir, "cron");
	return {
		cronDir,
		jobsPath: join(cronDir, "jobs.json"),
		runtimePath: join(cronDir, "daemon.runtime.json"),
		pidPath: join(cronDir, "daemon.pid"),
	};
}

function readStoreFile(path: string): Record<string, unknown> {
	if (!existsSync(path)) return { version: 1, jobs: [], history: [] };
	const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
	if (!isRecord(parsed)) throw new Error(`${path}: expected a JSON object`);
	return parsed;
}

function readDaemonStatus(paths: { runtimePath: string; pidPath: string }): CronDaemonStatus {
	let pid: number | undefined;
	if (existsSync(paths.runtimePath)) {
		try {
			const runtime = JSON.parse(readFileSync(paths.runtimePath, "utf-8")) as { pid?: unknown };
			if (typeof runtime.pid === "number") pid = runtime.pid;
		} catch {
			// Ignore malformed runtime file.
		}
	}
	if (pid === undefined && existsSync(paths.pidPath)) {
		try {
			const raw = readFileSync(paths.pidPath, "utf-8").trim();
			const parsed = Number.parseInt(raw, 10);
			if (Number.isInteger(parsed)) pid = parsed;
		} catch {
			// Ignore.
		}
	}
	let running = false;
	if (pid !== undefined) {
		try {
			process.kill(pid, 0);
			running = true;
		} catch {
			running = false;
		}
	}
	return { ...(pid !== undefined ? { pid } : {}), running };
}

function slugifyId(name: string): string {
	const slug = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return slug || `job-${Date.now()}`;
}

export function listCronJobs(options: CronApiOptions & { type?: string } = {}): CronJobsResult {
	const paths = cronPaths(options);
	const store = readStoreFile(paths.jobsPath);
	const rawJobs = Array.isArray(store.jobs) ? store.jobs : [];
	const jobs = rawJobs
		.filter(isRecord)
		.map((job) => job as unknown as CronJob)
		.filter((job) => !options.type || job.kind === options.type || job.type === options.type);
	return { jobs, daemon: readDaemonStatus(paths) };
}

export interface SaveCronJobInput {
	job: Partial<CronJob> & { id?: string; name?: string };
}

export async function saveCronJob(input: SaveCronJobInput, options: CronApiOptions = {}): Promise<{ job: CronJob }> {
	if (!isRecord(input.job)) throw new Error("save_cron_job requires a job object");
	const paths = cronPaths(options);
	const now = new Date().toISOString();
	let saved: CronJob | undefined;
	await withFileLockAsync(paths.jobsPath, async () => {
		const store = readStoreFile(paths.jobsPath);
		const jobs = Array.isArray(store.jobs) ? store.jobs.filter(isRecord) : [];
		const providedId = typeof input.job.id === "string" ? input.job.id.trim() : "";
		let id = providedId;
		let existingIndex = id ? jobs.findIndex((job) => job.id === id) : -1;
		if (!id) {
			if (!input.job.name) throw new Error("A new cron job requires a name");
			id = slugifyId(input.job.name);
			let suffix = 1;
			const taken = new Set(jobs.map((job) => job.id));
			const base = id;
			while (taken.has(id)) id = `${base}-${++suffix}`;
			existingIndex = -1;
		}
		const existing = existingIndex >= 0 ? jobs[existingIndex] : undefined;
		const merged: Record<string, unknown> = {
			...(existing ?? {}),
			...Object.fromEntries(Object.entries(input.job).filter(([, value]) => value !== undefined)),
			id,
			createdAt: existing?.createdAt ?? input.job.createdAt ?? now,
			updatedAt: now,
		};
		if (existingIndex >= 0) jobs[existingIndex] = merged;
		else jobs.push(merged);
		saved = merged as unknown as CronJob;
		atomicWriteFile(paths.jobsPath, `${JSON.stringify({ ...store, jobs }, null, 2)}\n`);
	});
	if (!saved) throw new Error("Failed to save cron job");
	return { job: saved };
}

export async function deleteCronJob(
	input: { id: string },
	options: CronApiOptions = {},
): Promise<{ deleted: true; id: string }> {
	const id = input.id.trim();
	if (!id) throw new Error("Cron job id is required");
	const paths = cronPaths(options);
	let removed = false;
	await withFileLockAsync(paths.jobsPath, async () => {
		const store = readStoreFile(paths.jobsPath);
		const jobs = Array.isArray(store.jobs) ? store.jobs.filter(isRecord) : [];
		const next = jobs.filter((job) => job.id !== id);
		if (next.length === jobs.length) return;
		removed = true;
		atomicWriteFile(paths.jobsPath, `${JSON.stringify({ ...store, jobs: next }, null, 2)}\n`);
	});
	if (!removed) throw new Error(`Cron job not found: ${id}`);
	return { deleted: true, id };
}

/**
 * Ask the running pi-cron daemon to run a job now. The daemon claims jobs whose
 * nextRunAt is due, so moving nextRunAt to now is the trigger.
 */
export async function runCronJob(
	input: { id: string },
	options: CronApiOptions = {},
): Promise<{ started: true; id: string }> {
	const id = input.id.trim();
	if (!id) throw new Error("Cron job id is required");
	const paths = cronPaths(options);
	let found = false;
	await withFileLockAsync(paths.jobsPath, async () => {
		const store = readStoreFile(paths.jobsPath);
		const jobs = Array.isArray(store.jobs) ? store.jobs.filter(isRecord) : [];
		const next = jobs.map((job) => {
			if (job.id !== id) return job;
			found = true;
			const now = new Date().toISOString();
			return { ...job, enabled: true, nextRunAt: now, updatedAt: now };
		});
		if (!found) return;
		atomicWriteFile(paths.jobsPath, `${JSON.stringify({ ...store, jobs: next }, null, 2)}\n`);
	});
	if (!found) throw new Error(`Cron job not found: ${id}`);
	return { started: true, id };
}
