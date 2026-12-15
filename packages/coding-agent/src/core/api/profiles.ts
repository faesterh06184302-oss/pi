/**
 * Standard pi API: named agent profiles (`settings.json` -> `profiles`).
 *
 * A profile bundles the resource restrictions the CLI applies with
 * `--profile <name>` (tools / extensions / skills / MCP / builtin tools).
 * Storage is the standard settings file, so `get_settings` / `update_settings`
 * can also read and write profiles. This module adds name-level operations
 * (whole-profile replace, delete) and the CLI-side resolution helpers.
 */

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Args } from "../../cli/args.ts";
import { CONFIG_DIR_NAME, getAgentDir } from "../../config.ts";
import { SettingsManager, type SettingsScope } from "../settings-manager.ts";
import { isRecord } from "./common.ts";

const PROFILE_KEYS = ["tools", "excludeTools", "extensions", "skills", "noBuiltinTools", "noMcp"] as const;
const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface ProfilesApiOptions {
	cwd?: string;
	agentDir?: string;
	settingsManager?: SettingsManager;
}

export interface AgentProfile {
	tools?: string[];
	excludeTools?: string[];
	extensions?: string[];
	skills?: string[];
	noBuiltinTools?: boolean;
	noMcp?: boolean;
}

export interface ProfilesSnapshot {
	profiles: Record<string, AgentProfile>;
	sources: { globalPath: string; projectPath: string };
}

export interface SetProfileInput {
	name: string;
	profile: AgentProfile;
	scope?: "user" | "project";
}

export interface SetProfileResult {
	name: string;
	profile: AgentProfile;
	settings: unknown;
}

export interface DeleteProfileInput {
	name: string;
	scope?: "user" | "project";
}

export interface DeleteProfileResult {
	name: string;
	deleted: boolean;
	settings: unknown;
}

function resolveOptions(options: ProfilesApiOptions = {}): {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
} {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	return { cwd, agentDir, settingsManager };
}

function validateName(value: unknown): string {
	if (typeof value !== "string" || !PROFILE_NAME_PATTERN.test(value)) {
		throw new Error("profile name must match [A-Za-z0-9][A-Za-z0-9._-]*");
	}
	return value;
}

function validateStringArray(field: string, value: unknown): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) {
		throw new Error(`${field} must be an array of non-empty strings`);
	}
	return value.map((item) => item.trim());
}

/** Validate and normalize a profile payload from an API caller. */
export function validateAgentProfile(value: unknown): AgentProfile {
	if (!isRecord(value)) throw new Error("profile must be an object");
	for (const key of Object.keys(value)) {
		if (!(PROFILE_KEYS as readonly string[]).includes(key)) {
			throw new Error(`unknown profile field "${key}" (allowed: ${PROFILE_KEYS.join(", ")})`);
		}
	}
	const profile: AgentProfile = {};
	if (value.tools !== undefined) profile.tools = validateStringArray("tools", value.tools);
	if (value.excludeTools !== undefined) profile.excludeTools = validateStringArray("excludeTools", value.excludeTools);
	if (value.extensions !== undefined) profile.extensions = validateStringArray("extensions", value.extensions);
	if (value.skills !== undefined) profile.skills = validateStringArray("skills", value.skills);
	if (value.noBuiltinTools !== undefined) {
		if (typeof value.noBuiltinTools !== "boolean") throw new Error("noBuiltinTools must be a boolean");
		profile.noBuiltinTools = value.noBuiltinTools;
	}
	if (value.noMcp !== undefined) {
		if (typeof value.noMcp !== "boolean") throw new Error("noMcp must be a boolean");
		profile.noMcp = value.noMcp;
	}
	return profile;
}

/** The effective profiles (global settings merged with trusted project settings). */
export function getProfiles(options: ProfilesApiOptions = {}): ProfilesSnapshot {
	const { cwd, agentDir, settingsManager } = resolveOptions(options);
	const raw = settingsManager.getSettings().profiles ?? {};
	const profiles: Record<string, AgentProfile> = {};
	for (const [name, value] of Object.entries(raw)) {
		if (isRecord(value)) profiles[name] = value as AgentProfile;
	}
	return {
		profiles,
		sources: {
			globalPath: join(agentDir, "settings.json"),
			projectPath: join(cwd, CONFIG_DIR_NAME, "settings.json"),
		},
	};
}

/** Create or replace one profile in the given settings scope. */
export async function setProfile(
	input: SetProfileInput,
	options: ProfilesApiOptions = {},
): Promise<SetProfileResult> {
	const name = validateName(input?.name);
	const profile = validateAgentProfile(input?.profile);
	const scope: SettingsScope = input.scope === "project" ? "project" : "global";
	const { settingsManager } = resolveOptions(options);
	const scoped =
		scope === "project" ? settingsManager.getProjectSettings() : settingsManager.getGlobalSettings();
	const existing = (scoped.profiles ?? {})[name] as Record<string, unknown> | undefined;
	// updateSettings deep-merges objects; explicit nulls turn the patch into a full replace
	// for keys the caller omitted from the new profile.
	const patch: Record<string, unknown> = { ...profile };
	if (existing) {
		for (const key of PROFILE_KEYS) {
			if (!(key in profile) && key in existing) patch[key] = null;
		}
	}
	settingsManager.updateSettings({ profiles: { [name]: patch } } as never, scope);
	await settingsManager.flush();
	return {
		name,
		profile,
		settings: settingsManager.getSettings(),
	};
}

/** Delete one profile from the given settings scope. */
export async function deleteProfile(
	input: DeleteProfileInput,
	options: ProfilesApiOptions = {},
): Promise<DeleteProfileResult> {
	const name = validateName(input?.name);
	const scope: SettingsScope = input.scope === "project" ? "project" : "global";
	const { settingsManager } = resolveOptions(options);
	const scoped =
		scope === "project" ? settingsManager.getProjectSettings() : settingsManager.getGlobalSettings();
	const existed = Boolean(scoped.profiles && Object.hasOwn(scoped.profiles, name));
	settingsManager.updateSettings({ profiles: { [name]: null } } as never, scope);
	await settingsManager.flush();
	return { name, deleted: existed, settings: settingsManager.getSettings() };
}

export interface ProfileDiagnostic {
	type: "warning" | "error";
	message: string;
}

export interface ResolvedProfile {
	name: string;
	profile: AgentProfile;
	/** Resolved extension paths / passthrough selectors (builtin:, packages). */
	extensions: string[];
	/** Resolved skill paths. */
	skills: string[];
	diagnostics: ProfileDiagnostic[];
}

function isPathLike(entry: string): boolean {
	return (
		entry.includes("/") ||
		entry.includes("\\") ||
		entry.startsWith(".") ||
		entry.startsWith("~") ||
		/\.(ts|js|mjs|cjs|md)$/.test(entry)
	);
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** Resolve the extension entries of a profile to paths pi's loader accepts. */
function resolveExtensions(entries: string[], agentDir: string, name: string, diagnostics: ProfileDiagnostic[]): string[] {
	const out: string[] = [];
	for (const entry of entries) {
		if (entry.startsWith("builtin:") || isPathLike(entry)) {
			out.push(entry);
			continue;
		}
		const base = join(agentDir, "extensions", entry);
		if (isDirectory(base) || existsSync(`${base}.ts`)) {
			out.push(base);
			continue;
		}
		diagnostics.push({
			type: "warning",
			message: `profile "${name}": extension "${entry}" not found under ${join(agentDir, "extensions")} (use a path to load it elsewhere)`,
		});
	}
	return out;
}

function resolveSkills(entries: string[], agentDir: string, name: string, diagnostics: ProfileDiagnostic[]): string[] {
	const out: string[] = [];
	for (const entry of entries) {
		if (isPathLike(entry)) {
			out.push(entry);
			continue;
		}
		const base = join(agentDir, "skills", entry);
		if (isDirectory(base)) {
			const skillFile = join(base, "SKILL.md");
			out.push(existsSync(skillFile) ? skillFile : base);
			continue;
		}
		diagnostics.push({
			type: "warning",
			message: `profile "${name}": skill "${entry}" not found under ${join(agentDir, "skills")} (use a path to load it elsewhere)`,
		});
	}
	return out;
}

/** Resolve a named profile against the effective settings. Throws when it does not exist. */
export function resolveProfile(name: string, options: ProfilesApiOptions = {}): ResolvedProfile {
	const { agentDir, settingsManager } = resolveOptions(options);
	const profiles = settingsManager.getSettings().profiles ?? {};
	if (!Object.hasOwn(profiles, name) || !isRecord(profiles[name])) {
		const known = Object.keys(profiles).sort();
		throw new Error(
			known.length > 0
				? `Unknown profile "${name}" (available: ${known.join(", ")})`
				: `Unknown profile "${name}" (no profiles defined in settings.json)`,
		);
	}
	const profile = profiles[name] as AgentProfile;
	const diagnostics: ProfileDiagnostic[] = [];
	const extensions = profile.extensions
		? resolveExtensions(profile.extensions, agentDir, name, diagnostics)
		: [];
	const skills = profile.skills ? resolveSkills(profile.skills, agentDir, name, diagnostics) : [];
	return { name, profile, extensions, skills, diagnostics };
}

/**
 * Apply the profile selected by `--profile` to parsed CLI args, using the same
 * fields the equivalent CLI flags would set. Explicit CLI flags win over the
 * profile for the tool allowlist; excludeTools are appended.
 */
export function applyProfileToArgs(
	parsed: Args,
	options: ProfilesApiOptions = {},
): ProfileDiagnostic[] {
	if (!parsed.profile) return [];
	let resolved: ResolvedProfile;
	try {
		resolved = resolveProfile(parsed.profile, options);
	} catch (error) {
		return [{ type: "error", message: error instanceof Error ? error.message : String(error) }];
	}
	const { profile } = resolved;
	if (profile.tools !== undefined && parsed.tools === undefined) {
		parsed.tools = [...profile.tools];
	}
	if (profile.excludeTools !== undefined) {
		parsed.excludeTools = [...(parsed.excludeTools ?? []), ...profile.excludeTools];
	}
	if (profile.noBuiltinTools) {
		parsed.noBuiltinTools = true;
	}
	if (profile.noMcp) {
		parsed.noMcp = true;
	}
	if (profile.extensions !== undefined) {
		// Allowlist: only the listed extensions load (discovery and built-ins off, like --no-extensions + -e).
		parsed.noExtensions = true;
		parsed.extensions = [...(parsed.extensions ?? []), ...resolved.extensions];
	}
	if (profile.skills !== undefined) {
		parsed.noSkills = true;
		parsed.skills = [...(parsed.skills ?? []), ...resolved.skills];
	}
	return resolved.diagnostics;
}
