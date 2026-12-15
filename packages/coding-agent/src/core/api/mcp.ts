/**
 * Standard pi API: MCP server configuration (mcp.json) and connectivity test.
 *
 * Reads merge the user file and, when trusted, the project overrides through
 * loadMcpConfig. Secrets (env/header/oauth values) never leave this module; only
 * key names are returned. Writes preserve the rest of the file and its layout.
 */

import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir, VERSION } from "../../config.ts";
import {
	addMcpServerConfig,
	loadMcpConfig,
	type McpServerEntry,
	removeMcpServerConfig,
	updateMcpServerConfig,
} from "../../extensions/mcp/config.ts";
import { validateMcpServerConfig } from "../mcp-servers.ts";
import { SettingsManager } from "../settings-manager.ts";
import { isRecord, withFileLock } from "./common.ts";

export interface McpApiOptions {
	cwd?: string;
	agentDir?: string;
	settingsManager?: SettingsManager;
}

export interface McpServerSummary {
	name: string;
	type: "stdio" | "http";
	command?: string;
	args?: string[];
	cwd?: string;
	envKeys?: string[];
	url?: string;
	headersKeys?: string[];
	oauth?: boolean;
	authProvider?: string;
	enabled: boolean;
	exposure: string;
	toolExposure?: unknown;
	description?: string;
	source: "user" | "project";
	status: "connected" | "connecting" | "disconnected" | "error" | "unknown";
	toolCount?: number;
}

function normalizeExposure(value: unknown): string {
	if (typeof value !== "string") return "codemode";
	return value === "codemode-deferred" ? "codemode" : value;
}

function summarizeEntry(entry: McpServerEntry): McpServerSummary {
	const config = entry.config as Record<string, unknown>;
	const isHttp = typeof config.url === "string";
	return {
		name: entry.name,
		type: isHttp ? "http" : "stdio",
		...(typeof config.command === "string" ? { command: config.command } : {}),
		...(Array.isArray(config.args) ? { args: config.args.map(String) } : {}),
		...(typeof config.cwd === "string" ? { cwd: config.cwd } : {}),
		...(isRecord(config.env) ? { envKeys: Object.keys(config.env) } : {}),
		...(typeof config.url === "string" ? { url: config.url } : {}),
		...(isRecord(config.headers) ? { headersKeys: Object.keys(config.headers) } : {}),
		...(config.oauth !== undefined ? { oauth: true } : {}),
		...(isRecord(config.auth) && typeof config.auth.provider === "string"
			? { authProvider: config.auth.provider }
			: {}),
		enabled: config.enabled !== false,
		exposure: normalizeExposure(config.exposure),
		...(config.toolExposure !== undefined ? { toolExposure: config.toolExposure } : {}),
		...(typeof config.description === "string" ? { description: config.description } : {}),
		source: entry.scope === "project" ? "project" : "user",
		status: "unknown",
	};
}

interface McpContext {
	cwd: string;
	agentDir: string;
	projectTrusted: boolean;
	userPath: string;
	projectPath: string;
}

function resolveMcpContext(options: McpApiOptions): McpContext {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	return {
		cwd,
		agentDir,
		projectTrusted: settingsManager.isProjectTrusted(),
		userPath: join(agentDir, "mcp.json"),
		projectPath: join(cwd, CONFIG_DIR_NAME, "mcp.json"),
	};
}

function loadServers(context: McpContext) {
	return loadMcpConfig({
		agentDir: context.agentDir,
		cwd: context.cwd,
		projectTrusted: context.projectTrusted,
	});
}

export interface McpServersResult {
	servers: McpServerSummary[];
	errors: string[];
}

export function readMcpConfig(options: McpApiOptions = {}): McpServersResult {
	const context = resolveMcpContext(options);
	const loaded = loadServers(context);
	return { servers: loaded.servers.map(summarizeEntry), errors: loaded.errors };
}

export interface SaveMcpServerInput {
	name: string;
	config: Record<string, unknown>;
	scope?: "user" | "project";
}

export function writeMcpServer(input: SaveMcpServerInput, options: McpApiOptions = {}): McpServerSummary {
	const name = input.name.trim();
	if (!name) throw new Error("MCP server name is required");
	if (!isRecord(input.config)) throw new Error("MCP server config must be an object");
	const validated = validateMcpServerConfig(name, input.config);
	if (typeof validated === "string") throw new Error(validated);
	const context = resolveMcpContext(options);
	const scope = input.scope === "project" ? "project" : "user";
	if (scope === "project" && !context.projectTrusted) {
		throw new Error("Project is not trusted; refusing to write project MCP configuration");
	}
	const path = scope === "project" ? context.projectPath : context.userPath;
	withFileLock(path, () => {
		addMcpServerConfig(path, name, validated);
	});
	const entry = loadServers(context).servers.find((server) => server.name === name);
	return entry
		? summarizeEntry(entry)
		: summarizeEntry({ name, config: validated, source: path, scope: scope === "project" ? "project" : "global" });
}

export interface DeleteMcpServerInput {
	name: string;
	scope?: "user" | "project";
}

export function removeMcpServer(
	input: DeleteMcpServerInput,
	options: McpApiOptions = {},
): { deleted: true; name: string } {
	const name = input.name.trim();
	if (!name) throw new Error("MCP server name is required");
	const context = resolveMcpContext(options);
	const scope = input.scope === "project" ? "project" : "user";
	if (scope === "project" && !context.projectTrusted) {
		throw new Error("Project is not trusted; refusing to edit project MCP configuration");
	}
	const path = scope === "project" ? context.projectPath : context.userPath;
	let removed = false;
	withFileLock(path, () => {
		removed = removeMcpServerConfig(path, name);
	});
	if (!removed) throw new Error(`MCP server not found in ${scope} config: ${name}`);
	return { deleted: true, name };
}

export interface SetMcpServerEnabledInput {
	name: string;
	enabled: boolean;
	scope?: "user" | "project";
}

export function setMcpServerEnabled(input: SetMcpServerEnabledInput, options: McpApiOptions = {}): McpServerSummary {
	const name = input.name.trim();
	if (!name) throw new Error("MCP server name is required");
	const context = resolveMcpContext(options);
	const loaded = loadServers(context);
	const entry = loaded.servers.find((server) => server.name === name);
	if (!entry) throw new Error(`MCP server not found: ${name}`);
	const scope = input.scope ?? (entry.scope === "project" ? "project" : "user");
	if (scope === "project" && !context.projectTrusted) {
		throw new Error("Project is not trusted; refusing to edit project MCP configuration");
	}
	const path = scope === "project" ? context.projectPath : context.userPath;
	if (scope === "user" && entry.scope === "project") {
		throw new Error(`MCP server "${name}" is defined in project configuration; use scope "project"`);
	}
	withFileLock(path, () => {
		updateMcpServerConfig(path, name, { enabled: input.enabled }, { override: scope === "project" });
	});
	const updated = loadServers(context).servers.find((server) => server.name === name);
	return updated ? summarizeEntry(updated) : summarizeEntry(entry);
}

export interface TestMcpServerInput {
	name?: string;
	config?: Record<string, unknown>;
}

export interface TestMcpServerResult {
	ok: boolean;
	server?: McpServerSummary;
	tools?: string[];
	error?: string;
}

export async function testMcpServer(
	input: TestMcpServerInput,
	options: McpApiOptions = {},
): Promise<TestMcpServerResult> {
	const context = resolveMcpContext(options);
	let name = input.name?.trim();
	let config: Record<string, unknown> | undefined;
	let entry: McpServerEntry | undefined;
	if (input.config !== undefined) {
		if (!name) name = "test";
		if (!isRecord(input.config)) throw new Error("MCP server config must be an object");
		const validated = validateMcpServerConfig(name, input.config);
		if (typeof validated === "string") throw new Error(validated);
		config = validated as unknown as Record<string, unknown>;
		entry = { name, config: validated, source: "api" };
	} else {
		if (!name) throw new Error("test_mcp_server requires name or config");
		entry = loadServers(context).servers.find((server) => server.name === name);
		if (!entry) throw new Error(`MCP server not found: ${name}`);
		config = entry.config as unknown as Record<string, unknown>;
	}
	const summary: McpServerSummary = {
		...summarizeEntry(entry),
		status: "connecting",
	};
	try {
		const [{ McpClient }, { createDefaultTransport }] = await Promise.all([
			import("@earendil-works/pi-mcp"),
			import("../../extensions/mcp/runtime.ts"),
		]);
		const timeoutSeconds = typeof config?.timeout === "number" ? config.timeout : 60;
		const client = new McpClient({
			name: "pi",
			version: VERSION,
			protocol: "auto",
			requestTimeoutMs: timeoutSeconds * 1000,
			roots: [{ uri: pathToFileURL(context.cwd).href, name: basename(context.cwd) }],
		});
		const transport = createDefaultTransport(entry, context.cwd, undefined);
		try {
			await client.connect(transport);
			const tools = client.serverCapabilities?.tools ? (await client.listTools()).map((tool) => tool.name) : [];
			return {
				ok: true,
				server: { ...summary, status: "connected", toolCount: tools.length },
				tools,
			};
		} finally {
			await client.close().catch(() => undefined);
		}
	} catch (error) {
		return {
			ok: false,
			server: { ...summary, status: "error" },
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
