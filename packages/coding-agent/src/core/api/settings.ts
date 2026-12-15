/**
 * Standard pi API: settings read/write.
 *
 * Wraps SettingsManager: returns both scopes plus the effective settings and
 * applies partial patches (deep merge, arrays replace, null deletes) while
 * ignoring unknown keys instead of writing them to the file.
 */

import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../../config.ts";
import { SettingsManager, type SettingsScope } from "../settings-manager.ts";
import { SettingsSchema } from "../settings-schema.ts";
import { isRecord } from "./common.ts";

const SETTINGS_KEYS: ReadonlySet<string> = new Set(Object.keys(SettingsSchema.properties));

export interface SettingsApiOptions {
	cwd?: string;
	agentDir?: string;
	settingsManager?: SettingsManager;
}

export interface SettingsDiagnostic {
	type: "info" | "warning" | "error";
	message: string;
	path?: string;
}

export interface SettingsSnapshot {
	settings: unknown;
	global: unknown;
	project: unknown;
	sources: { globalPath: string; projectPath: string };
	projectTrusted: boolean;
	diagnostics: SettingsDiagnostic[];
}

function resolveOptions(options: SettingsApiOptions = {}): {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
} {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	return { cwd, agentDir, settingsManager };
}

export function getSettingsSnapshot(options: SettingsApiOptions = {}): SettingsSnapshot {
	const { cwd, agentDir, settingsManager } = resolveOptions(options);
	return {
		settings: settingsManager.getSettings(),
		global: settingsManager.getGlobalSettings(),
		project: settingsManager.getProjectSettings(),
		sources: {
			globalPath: join(agentDir, "settings.json"),
			projectPath: join(cwd, CONFIG_DIR_NAME, "settings.json"),
		},
		projectTrusted: settingsManager.isProjectTrusted(),
		diagnostics: settingsManager.drainErrors().map((error) => ({
			type: "error" as const,
			message: error.error.message,
			path: error.path,
		})),
	};
}

export interface UpdateSettingsInput {
	scope?: "user" | "project";
	patch: Record<string, unknown>;
	cwd?: string;
	agentDir?: string;
}

export interface UpdateSettingsResult {
	settings: unknown;
	applied: string[];
	ignored: string[];
	diagnostics: SettingsDiagnostic[];
}

export async function updateSettings(
	input: UpdateSettingsInput,
	options: SettingsApiOptions = {},
): Promise<UpdateSettingsResult> {
	if (!isRecord(input.patch)) throw new Error("update_settings requires an object patch");
	const scope: SettingsScope = input.scope === "project" ? "project" : "global";
	const { agentDir, settingsManager } = resolveOptions({
		cwd: options.cwd ?? input.cwd,
		agentDir: options.agentDir ?? input.agentDir,
		settingsManager: options.settingsManager,
	});
	const { applied, ignored } = settingsManager.updateSettings(
		input.patch as Parameters<SettingsManager["updateSettings"]>[0],
		scope,
		SETTINGS_KEYS,
	);
	await settingsManager.flush();
	const diagnostics: SettingsDiagnostic[] = ignored.map((key) => ({
		type: "warning" as const,
		message: `Unknown setting ignored: ${key}`,
		path: join(agentDir, "settings.json"),
	}));
	for (const error of settingsManager.drainErrors()) {
		diagnostics.push({
			type: "error" as const,
			message: error.error.message,
			path: error.path,
		});
	}
	return { settings: settingsManager.getSettings(), applied, ignored, diagnostics };
}

/** Re-exported for callers that only need the known key list. */
export function getKnownSettingKeys(): string[] {
	return [...SETTINGS_KEYS];
}
