/**
 * Standard pi API: system prompt layer files (SYSTEM.md / APPEND_SYSTEM.md).
 *
 * Reads follow pi's resolution order: a trusted project file wins over the
 * user file. Writes keep a timestamped backup before touching a file; `null`
 * deletes the file. Callers reload the session afterwards for the change to
 * take effect.
 */

import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../../config.ts";
import type { ResourceLoader } from "../resource-loader.ts";
import { SettingsManager } from "../settings-manager.ts";
import { atomicWriteFile } from "./common.ts";

export interface PromptConfigApiOptions {
	cwd?: string;
	agentDir?: string;
	settingsManager?: SettingsManager;
	resourceLoader?: Pick<
		ResourceLoader,
		| "getSystemPrompt"
		| "getSystemPromptSource"
		| "getAppendSystemPrompt"
		| "getAppendSystemPromptSources"
		| "getAgentsFiles"
	>;
}

export interface PromptLayer {
	text: string;
	path?: string;
	source?: "user" | "project";
}

export interface PromptConfigResult {
	systemPrompt: PromptLayer;
	appendSystemPrompt: PromptLayer[];
	agentsFiles: Array<{ path: string; content: string }>;
	paths: {
		user: { systemPrompt: string; appendSystemPrompt: string };
		project: { systemPrompt: string; appendSystemPrompt: string };
	};
}

export interface PromptPaths {
	user: { systemPrompt: string; appendSystemPrompt: string };
	project: { systemPrompt: string; appendSystemPrompt: string };
}

function resolvePromptPaths(options: PromptConfigApiOptions): PromptPaths {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	return {
		user: {
			systemPrompt: join(agentDir, "SYSTEM.md"),
			appendSystemPrompt: join(agentDir, "APPEND_SYSTEM.md"),
		},
		project: {
			systemPrompt: join(cwd, CONFIG_DIR_NAME, "SYSTEM.md"),
			appendSystemPrompt: join(cwd, CONFIG_DIR_NAME, "APPEND_SYSTEM.md"),
		},
	};
}

function sourceOfPath(path: string, paths: PromptPaths): "user" | "project" {
	return path === paths.project.systemPrompt || path === paths.project.appendSystemPrompt ? "project" : "user";
}

export function readPromptConfig(options: PromptConfigApiOptions = {}): PromptConfigResult {
	const paths = resolvePromptPaths(options);
	const loader = options.resourceLoader;
	const systemText = loader?.getSystemPrompt();
	const systemSource = loader?.getSystemPromptSource();
	const appendTexts = loader?.getAppendSystemPrompt() ?? [];
	const appendSources = loader?.getAppendSystemPromptSources() ?? [];
	const agentsFiles = loader?.getAgentsFiles().agentsFiles ?? [];

	const systemPrompt: PromptLayer =
		systemText !== undefined
			? {
					text: systemText,
					...(systemSource ? { path: systemSource.path, source: sourceOfPath(systemSource.path, paths) } : {}),
				}
			: { text: "" };
	const appendSystemPrompt: PromptLayer[] = appendTexts.map((text, index) => {
		const path = appendSources[index]?.path;
		return { text, ...(path ? { path, source: sourceOfPath(path, paths) } : {}) };
	});

	return {
		systemPrompt,
		appendSystemPrompt,
		agentsFiles: agentsFiles.map((file) => ({ path: file.path, content: file.content })),
		paths,
	};
}

export interface WritePromptConfigInput {
	scope: "user" | "project";
	systemPrompt?: string | null;
	appendSystemPrompt?: string | null;
}

export interface WritePromptConfigResult {
	saved: true;
	paths: { systemPrompt?: string; appendSystemPrompt?: string };
	backups: string[];
}

function backupExisting(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	const backup = `${path}.bak-${Date.now()}`;
	copyFileSync(path, backup);
	return backup;
}

function writeLayerFile(path: string, content: string | null, backups: string[]): void {
	if (content === null) {
		const backup = backupExisting(path);
		if (backup) backups.push(backup);
		rmSync(path, { force: true });
		return;
	}
	const backup = backupExisting(path);
	if (backup) backups.push(backup);
	atomicWriteFile(path, content);
}

export function writePromptConfig(
	input: WritePromptConfigInput,
	options: PromptConfigApiOptions = {},
): WritePromptConfigResult {
	const scope = input.scope === "project" ? "project" : "user";
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	if (scope === "project") {
		const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
		if (!settingsManager.isProjectTrusted()) {
			throw new Error("Project is not trusted; refusing to write project prompt files");
		}
	}
	if (input.systemPrompt === undefined && input.appendSystemPrompt === undefined) {
		throw new Error("set_prompt_config requires systemPrompt or appendSystemPrompt");
	}
	const paths = resolvePromptPaths(options);
	const target = scope === "project" ? paths.project : paths.user;
	const backups: string[] = [];
	const saved: { systemPrompt?: string; appendSystemPrompt?: string } = {};
	if (input.systemPrompt !== undefined) {
		writeLayerFile(target.systemPrompt, input.systemPrompt, backups);
		saved.systemPrompt = target.systemPrompt;
	}
	if (input.appendSystemPrompt !== undefined) {
		writeLayerFile(target.appendSystemPrompt, input.appendSystemPrompt, backups);
		saved.appendSystemPrompt = target.appendSystemPrompt;
	}
	return { saved: true, paths: saved, backups };
}

/** Convenience for reading a file layer directly (used by tests and diagnostics). */
export function readPromptLayerFile(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	return readFileSync(path, "utf-8");
}
