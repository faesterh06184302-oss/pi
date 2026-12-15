/**
 * Standard pi API: configuration backups.
 *
 * Backups live under `<agentDir>/backups/<name>/` with a manifest.json and copy
 * only configuration/resources; auth.json and sessions are never included.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../../config.ts";

export const DEFAULT_BACKUP_INCLUDES = [
	"settings.json",
	"models.json",
	"mcp.json",
	"SYSTEM.md",
	"APPEND_SYSTEM.md",
	"chat-profile.json",
	"skills",
	"extensions",
	"prompts",
	"cron/jobs.json",
] as const;

export interface BackupManifest {
	name: string;
	path: string;
	createdAt: string;
	sizeBytes: number;
	includes: string[];
	note?: string;
}

interface BackupsContext {
	agentDir: string;
	backupsDir: string;
}

function resolveContext(options: { agentDir?: string } = {}): BackupsContext {
	const agentDir = options.agentDir ?? getAgentDir();
	return { agentDir, backupsDir: join(agentDir, "backups") };
}

function dirSize(path: string): number {
	const stats = statSync(path);
	if (!stats.isDirectory()) return stats.size;
	let total = 0;
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		total += dirSize(join(path, entry.name));
	}
	return total;
}

function validateName(name: string): string {
	const trimmed = name.trim();
	if (!trimmed || trimmed === "." || trimmed === ".." || /[\\/]/.test(trimmed)) {
		throw new Error(`Invalid backup name: ${name}`);
	}
	return trimmed;
}

export function listBackups(options: { agentDir?: string } = {}): { backups: BackupManifest[] } {
	const { backupsDir } = resolveContext(options);
	if (!existsSync(backupsDir)) return { backups: [] };
	const backups: BackupManifest[] = [];
	for (const entry of readdirSync(backupsDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const manifestPath = join(backupsDir, entry.name, "manifest.json");
		if (!existsSync(manifestPath)) continue;
		try {
			const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as BackupManifest;
			backups.push(manifest);
		} catch {
			// Ignore malformed manifests.
		}
	}
	backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	return { backups };
}

export interface CreateBackupInput {
	includes?: string[];
	note?: string;
}

export function createBackup(
	input: CreateBackupInput = {},
	options: { agentDir?: string } = {},
): { backup: BackupManifest } {
	const { agentDir, backupsDir } = resolveContext(options);
	const includes = input.includes && input.includes.length > 0 ? input.includes : [...DEFAULT_BACKUP_INCLUDES];
	for (const item of includes) {
		if (item.includes("..") || item.startsWith("/") || item === "auth.json" || item.startsWith("sessions")) {
			throw new Error(`Backup item not allowed: ${item}`);
		}
	}
	const now = new Date();
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	const name = `backup-${stamp}`;
	const dir = join(backupsDir, name);
	mkdirSync(dir, { recursive: true });
	const copied: string[] = [];
	for (const item of includes) {
		const source = join(agentDir, item);
		if (!existsSync(source)) continue;
		const target = join(dir, "files", item);
		mkdirSync(join(target, ".."), { recursive: true });
		cpSync(source, target, { recursive: true });
		copied.push(item);
	}
	const manifest: BackupManifest = {
		name,
		path: dir,
		createdAt: now.toISOString(),
		sizeBytes: existsSync(join(dir, "files")) ? dirSize(join(dir, "files")) : 0,
		includes: copied,
		...(input.note ? { note: input.note } : {}),
	};
	writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");
	return { backup: manifest };
}

export function deleteBackup(
	input: { name: string },
	options: { agentDir?: string } = {},
): { deleted: true; name: string } {
	const name = validateName(input.name);
	const { backupsDir } = resolveContext(options);
	const dir = join(backupsDir, name);
	if (!existsSync(dir)) throw new Error(`Backup not found: ${name}`);
	rmSync(dir, { recursive: true, force: true });
	return { deleted: true, name };
}

export function restoreBackup(
	input: { name: string },
	options: { agentDir?: string } = {},
): { restored: string[]; restartRequired: true; safetyBackup: string } {
	const name = validateName(input.name);
	const { agentDir, backupsDir } = resolveContext(options);
	const dir = join(backupsDir, name);
	const manifestPath = join(dir, "manifest.json");
	if (!existsSync(manifestPath)) throw new Error(`Backup not found: ${name}`);
	const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as BackupManifest;
	const safety = createBackup({ note: `before restore of ${name}` }, options);
	const restored: string[] = [];
	for (const item of manifest.includes) {
		const source = join(dir, "files", item);
		if (!existsSync(source)) continue;
		const target = join(agentDir, item);
		mkdirSync(join(target, ".."), { recursive: true });
		cpSync(source, target, { recursive: true });
		restored.push(item);
	}
	return { restored, restartRequired: true, safetyBackup: safety.backup.name };
}
