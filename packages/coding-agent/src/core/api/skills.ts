/**
 * Standard pi API: skills listing, file reading, saving and deleting.
 *
 * Reads go through the ResourceLoader / loadSkills so the result matches what
 * the agent sees. Writes are restricted to the user and project skill
 * directories and cannot escape them.
 */

import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../../config.ts";
import { isPathWithin, resolvePath } from "../../utils/paths.ts";
import type { ResourceDiagnostic } from "../diagnostics.ts";
import type { ResourceLoader } from "../resource-loader.ts";
import { loadSkills, type Skill } from "../skills.ts";
import { atomicWriteFile } from "./common.ts";

const MAX_SKILL_FILE_BYTES = 512 * 1024;

export interface SkillsApiOptions {
	cwd?: string;
	agentDir?: string;
	resourceLoader?: Pick<ResourceLoader, "getSkills">;
}

export interface SkillSummary {
	name: string;
	description: string;
	path: string;
	baseDir: string;
	scope: string;
	origin: string;
	source: string;
	disableModelInvocation: boolean;
}

export interface ListSkillsResult {
	skills: SkillSummary[];
	diagnostics: ResourceDiagnostic[];
}

function getSkills(options: SkillsApiOptions): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
	if (options.resourceLoader) return options.resourceLoader.getSkills();
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	return loadSkills({ cwd, agentDir, skillPaths: [], includeDefaults: true });
}

export function listSkills(options: SkillsApiOptions = {}): ListSkillsResult {
	const { skills, diagnostics } = getSkills(options);
	return {
		skills: skills.map((skill) => ({
			name: skill.name,
			description: skill.description,
			path: skill.filePath,
			baseDir: skill.baseDir,
			scope: skill.sourceInfo.scope,
			origin: skill.sourceInfo.origin,
			source: skill.sourceInfo.source,
			disableModelInvocation: skill.disableModelInvocation,
		})),
		diagnostics,
	};
}

export interface ReadSkillFileInput {
	name: string;
	file?: string;
}

export interface ReadSkillFileResult {
	path: string;
	content: string;
	truncated: boolean;
}

function findSkill(name: string, options: SkillsApiOptions): Skill {
	const { skills } = getSkills(options);
	const skill = skills.find((candidate) => candidate.name === name);
	if (!skill) throw new Error(`Skill not found: ${name}`);
	return skill;
}

export function readSkillFile(input: ReadSkillFileInput, options: SkillsApiOptions = {}): ReadSkillFileResult {
	const skill = findSkill(input.name, options);
	const baseDir = resolvePath(skill.baseDir, process.cwd());
	const requested = input.file ?? "SKILL.md";
	if (requested.includes("\0")) throw new Error("Invalid file path");
	const target = resolvePath(requested, baseDir);
	if (!isPathWithin(baseDir, target)) {
		throw new Error(`File is outside the skill directory: ${requested}`);
	}
	if (!existsSync(target)) throw new Error(`File not found in skill "${input.name}": ${requested}`);
	const stats = statSync(target);
	if (!stats.isFile()) throw new Error(`Not a file: ${requested}`);
	const truncated = stats.size > MAX_SKILL_FILE_BYTES;
	const text = readFileSync(target, "utf-8");
	return {
		path: target,
		content: truncated ? text.slice(0, MAX_SKILL_FILE_BYTES) : text,
		truncated,
	};
}

const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function skillDirectory(name: string, scope: "user" | "project", options: SkillsApiOptions): string {
	if (!SKILL_NAME_PATTERN.test(name)) {
		throw new Error(`Invalid skill name: ${name}`);
	}
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	return scope === "project"
		? resolvePath(join(CONFIG_DIR_NAME, "skills", name), cwd)
		: resolvePath(join(agentDir, "skills", name));
}

export interface SaveSkillFile {
	path: string;
	content: string;
}

export interface SaveSkillInput {
	name: string;
	files?: SaveSkillFile[];
	content?: string;
	scope?: "user" | "project";
}

export interface SaveSkillResult {
	name: string;
	path: string;
	files: string[];
}

export function saveSkill(input: SaveSkillInput, options: SkillsApiOptions = {}): SaveSkillResult {
	const scope = input.scope === "project" ? "project" : "user";
	const dir = skillDirectory(input.name, scope, options);
	const files: SaveSkillFile[] =
		input.files && input.files.length > 0
			? input.files
			: input.content !== undefined
				? [{ path: "SKILL.md", content: input.content }]
				: [];
	if (files.length === 0) throw new Error("save_skill requires content or files");
	const written: string[] = [];
	for (const file of files) {
		if (!file.path || file.path.includes("\0")) throw new Error("Invalid skill file path");
		const target = resolvePath(file.path, dir);
		if (!isPathWithin(dir, target) || target === dir) {
			throw new Error(`Skill file escapes the skill directory: ${file.path}`);
		}
		atomicWriteFile(target, file.content);
		written.push(target);
	}
	return { name: input.name, path: dir, files: written };
}

export interface DeleteSkillInput {
	name: string;
	scope?: "user" | "project";
}

export function deleteSkill(input: DeleteSkillInput, options: SkillsApiOptions = {}): { deleted: true } {
	const skill = findSkill(input.name, options);
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const userDir = resolvePath(join(agentDir, "skills"));
	const projectDir = resolvePath(join(cwd, CONFIG_DIR_NAME, "skills"));
	const baseDir = resolvePath(skill.baseDir, process.cwd());
	if (!isPathWithin(userDir, baseDir) && !isPathWithin(projectDir, baseDir)) {
		throw new Error(`Skill "${input.name}" is not in a user or project skill directory`);
	}
	if (baseDir === userDir || baseDir === projectDir) {
		throw new Error(`Refusing to delete shared skill directory for "${input.name}"`);
	}
	const target = existsSync(skill.filePath) ? baseDir : skill.filePath;
	rmSync(target, { recursive: true, force: true });
	return { deleted: true };
}

/** Relative path of a skill file within its skill directory (for diagnostics). */
export function skillRelativePath(skill: Skill, filePath: string): string {
	return relative(skill.baseDir, filePath);
}
