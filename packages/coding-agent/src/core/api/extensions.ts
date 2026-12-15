/**
 * Standard pi API: extension/package listing, enable/disable and package management.
 *
 * Listing comes from ResourceLoader and the settings' package list. Enable/disable
 * writes the same `+path` / `-path` modifiers (and `+builtin:<name>` / `-builtin:<name>`
 * for built-in extensions) that pi's resource resolution already understands.
 */

import { basename } from "node:path";
import { getAgentDir } from "../../config.ts";
import { DefaultPackageManager, type PackageUpdate } from "../package-manager.ts";
import type { ResourceLoader } from "../resource-loader.ts";
import { SettingsManager, type SettingsScope } from "../settings-manager.ts";
import { isRecord } from "./common.ts";

export interface ExtensionsApiOptions {
	cwd?: string;
	agentDir?: string;
	resourceLoader?: Pick<ResourceLoader, "getExtensions">;
	settingsManager?: SettingsManager;
}

export interface ExtensionSummary {
	name: string;
	path: string;
	resolvedPath: string;
	source: string;
	scope: string;
	origin: string;
	builtin: boolean;
	hidden: boolean;
	tools: string[];
	commands: string[];
	flags: string[];
}

export interface PackageSummary {
	source: string;
	scope: "user" | "project";
	installedPath?: string;
	autoload?: boolean;
}

export interface ExtensionsSnapshot {
	extensions: ExtensionSummary[];
	packages: PackageSummary[];
	errors: Array<{ path: string; error: string }>;
	warnings: Array<{ path: string; warning: string }>;
}

function extensionName(path: string, source: string, origin: string): string {
	if (origin === "package" && source) {
		const withoutPrefix = source.replace(/^(npm|git):/, "");
		const last = withoutPrefix.split("/").filter(Boolean).pop();
		if (last) return last;
	}
	return basename(path).replace(/\.(ts|js|mjs|cjs)$/, "");
}

export function listExtensionsSnapshot(options: ExtensionsApiOptions = {}): ExtensionsSnapshot {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const result = options.resourceLoader?.getExtensions();
	if (options.resourceLoader && !result) throw new Error("Resource loader returned no extensions");
	const extensions = result?.extensions ?? [];
	const packages: PackageSummary[] = [];
	for (const scope of ["user", "project"] as const) {
		const settings = scope === "user" ? settingsManager.getGlobalSettings() : settingsManager.getProjectSettings();
		for (const entry of settings.packages ?? []) {
			if (typeof entry === "string") {
				packages.push({ source: entry, scope });
			} else if (isRecord(entry) && typeof entry.source === "string") {
				packages.push({
					source: entry.source,
					scope,
					...(typeof entry.autoload === "boolean" ? { autoload: entry.autoload } : {}),
				});
			}
		}
	}
	return {
		extensions: extensions
			.filter((extension) => !extension.hidden)
			.map((extension) => ({
				name: extensionName(extension.path, extension.sourceInfo.source, extension.sourceInfo.origin),
				path: extension.path,
				resolvedPath: extension.resolvedPath,
				source: extension.sourceInfo.source,
				scope: extension.sourceInfo.scope,
				origin: extension.sourceInfo.origin,
				builtin: extension.path.startsWith("builtin:"),
				hidden: Boolean(extension.hidden),
				tools: [...extension.tools.keys()],
				commands: [...extension.commands.keys()],
				flags: [...extension.flags.keys()],
			})),
		packages,
		errors: result?.errors ?? [],
		warnings: result?.warnings ?? [],
	};
}

export interface SetExtensionEnabledInput {
	name?: string;
	path?: string;
	enabled: boolean;
	scope?: "user" | "project";
}

export interface SetExtensionEnabledResult {
	enabled: boolean;
	path: string;
	settings: unknown;
}

export async function setExtensionEnabled(
	input: SetExtensionEnabledInput,
	options: ExtensionsApiOptions = {},
): Promise<SetExtensionEnabledResult> {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const result = options.resourceLoader?.getExtensions();
	const extension = result?.extensions.find(
		(candidate) =>
			(input.path !== undefined && (candidate.path === input.path || candidate.resolvedPath === input.path)) ||
			(input.name !== undefined &&
				(extensionName(candidate.path, candidate.sourceInfo.source, candidate.sourceInfo.origin) === input.name ||
					candidate.path === `builtin:${input.name}`)),
	);
	let target = input.path;
	if (extension) {
		target = extension.path.startsWith("builtin:") ? extension.path : extension.resolvedPath;
	}
	if (!target) throw new Error("Extension not found; pass name or path of a loaded extension");

	const scope: SettingsScope = input.scope === "project" ? "project" : "global";
	const current = scope === "project" ? settingsManager.getProjectSettings() : settingsManager.getGlobalSettings();
	const entries = [...(current.extensions ?? [])];
	const isPatternMatch = (entry: string) =>
		entry === target ||
		entry === `+${target}` ||
		entry === `-${target}` ||
		entry === `!${target}` ||
		entry === `+builtin:${input.name ?? ""}` ||
		entry === `-builtin:${input.name ?? ""}`;
	const filtered = entries.filter((entry) => !isPatternMatch(entry));
	filtered.push(`${input.enabled ? "+" : "-"}${target}`);
	settingsManager.updateSettings({ extensions: filtered }, scope);
	await settingsManager.flush();
	return {
		enabled: input.enabled,
		path: target,
		settings: settingsManager.getSettings(),
	};
}

function createPackageManager(options: ExtensionsApiOptions) {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const extensions = options.resourceLoader?.getExtensions()?.extensions ?? [];
	const builtinExtensions = extensions
		.filter((extension) => extension.path.startsWith("builtin:"))
		.map((extension) => extension.path.slice("builtin:".length));
	return {
		settingsManager,
		packageManager: new DefaultPackageManager({ cwd, agentDir, settingsManager, builtinExtensions }),
	};
}

export interface InstallPackageInput {
	source: string;
	scope?: "user" | "project";
}

export async function installPackage(
	input: InstallPackageInput,
	options: ExtensionsApiOptions = {},
): Promise<{ source: string; installedPath?: string; settings: unknown }> {
	if (!input.source || !input.source.trim()) throw new Error("Package source is required");
	const { packageManager, settingsManager } = createPackageManager(options);
	await packageManager.installAndPersist(input.source.trim(), { local: input.scope === "project" });
	const scope = input.scope === "project" ? "project" : "user";
	const installedPath = packageManager.getInstalledPath(input.source.trim(), scope);
	return {
		source: input.source.trim(),
		...(installedPath ? { installedPath } : {}),
		settings: settingsManager.getSettings(),
	};
}

export async function removePackage(
	input: InstallPackageInput,
	options: ExtensionsApiOptions = {},
): Promise<{ removed: boolean; source: string }> {
	if (!input.source || !input.source.trim()) throw new Error("Package source is required");
	const { packageManager } = createPackageManager(options);
	const removed = await packageManager.removeAndPersist(input.source.trim(), { local: input.scope === "project" });
	return { removed, source: input.source.trim() };
}

export async function updatePackages(
	input: { source?: string } = {},
	options: ExtensionsApiOptions = {},
): Promise<{ updated: string[] }> {
	const { packageManager } = createPackageManager(options);
	await packageManager.update(input.source);
	return { updated: input.source ? [input.source] : [] };
}

export async function checkPackageUpdates(options: ExtensionsApiOptions = {}): Promise<{ updates: PackageUpdate[] }> {
	const { packageManager } = createPackageManager(options);
	const updates = await packageManager.checkForAvailableUpdates();
	return { updates };
}
