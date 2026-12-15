/**
 * Built-in `plugin-manager` extension: lets the model list extensions ("plugins") and
 * enable/disable them by name or path. Toggle writes the same `+path` / `-path`
 * modifiers as `set_extension_enabled` (core/api/extensions.ts); the change is applied
 * by scheduling the `/plugin-reload` command once the agent settles (tools cannot
 * reload while streaming).
 *
 * Registered in `src/extensions/index.ts` so every CLI session gets the tools. SDK
 * sessions get them via `createPluginManagerExtension()` in their extension factories.
 */

import { basename, dirname } from "node:path";
import { Type } from "typebox";
import { getAgentDir } from "../../config.ts";
import { setExtensionEnabled } from "../../core/api/extensions.ts";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import type { ResolvedResource } from "../../core/package-manager.ts";
import { DefaultPackageManager } from "../../core/package-manager.ts";
import { SettingsManager } from "../../core/settings-manager.ts";

/** Names of built-in extensions that DefaultPackageManager resolves as `builtin:<name>`. */
const BUILTIN_NAMES = ["llama.cpp", "codemode", "tool-search", "mcp", "plugin-manager"];

function extensionName(path: string): string {
	if (path.startsWith("builtin:")) return path.slice("builtin:".length);
	const base = basename(path).replace(/\.(ts|js|mjs|cjs)$/, "");
	// Directory extensions resolve to <dir>/index.ts (or index.js): use the directory name.
	if (base === "index") {
		const dir = basename(dirname(path));
		if (dir) return dir;
	}
	return base;
}

async function resolveExtensions(cwd: string) {
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const packageManager = new DefaultPackageManager({
		cwd,
		agentDir,
		settingsManager,
		builtinExtensions: BUILTIN_NAMES,
	});
	const resolved = await packageManager.resolve();
	return { agentDir, settingsManager, extensions: resolved.extensions };
}

function describe(resource: ResolvedResource): Record<string, unknown> {
	return {
		name: extensionName(resource.path),
		path: resource.path,
		enabled: resource.enabled,
		source: resource.metadata.source,
		scope: resource.metadata.scope,
	};
}

export function createPluginManagerExtension(): ExtensionFactory {
	return (pi) => {
		let reloadPending = false;

		pi.registerTool({
			name: "plugin_list",
			label: "Plugin List",
			description:
				"列出当前 pi 的插件（扩展）：名字、路径、启用状态、来源。在启用/禁用插件之前先查一遍，" +
				"拿准确的名字；用户问「装了哪些插件/插件开着吗」也用它。",
			parameters: Type.Object({}),
			async execute(_id, _params, _signal, _onUpdate, ctx) {
				const { extensions } = await resolveExtensions(ctx.cwd);
				const list = extensions.map(describe);
				return {
					content: [{ type: "text", text: JSON.stringify(list, null, 1) }],
					details: { count: list.length },
				};
			},
		});

		pi.registerTool({
			name: "plugin_set_enabled",
			label: "Set Plugin Enabled",
			description:
				"启用或禁用一个 pi 插件（扩展）。按 plugin_list 给的名字或 path 定位；写入 settings.json 的 " +
				"extensions 修改项，本轮回复结束后自动 reload 生效（禁用后它的工具/命令会消失）。" +
				"禁用关键插件（如 auth、executor-mode）前想清楚后果。",
			parameters: Type.Object({
				name: Type.Optional(Type.String({ description: "插件名（扩展目录名、builtin 名或 package 名）" })),
				path: Type.Optional(Type.String({ description: "插件路径；没有指定 name 时用它唯一锁定一个插件" })),
				enabled: Type.Boolean({ description: "true 启用，false 禁用" }),
			}),
			async execute(_id, params, _signal, _onUpdate, ctx) {
				const { agentDir, settingsManager, extensions } = await resolveExtensions(ctx.cwd);
				const name = params.name?.trim();
				const path = params.path?.trim();
				if (!name && !path) {
					return { content: [{ type: "text", text: "需要 name 或 path。" }], details: {} };
				}
				const matches = extensions.filter(
					(r) => (path !== undefined && r.path === path) || (name !== undefined && extensionName(r.path) === name),
				);
				if (matches.length > 1) {
					return {
						content: [
							{
								type: "text",
								text: `匹配到多个插件，请用 path 指定：\n${matches.map((m) => m.path).join("\n")}`,
							},
						],
						details: {},
					};
				}
				const target = matches[0];
				const input = {
					name: name ?? (target ? extensionName(target.path) : undefined),
					path: path ?? target?.path,
					enabled: params.enabled,
				};
				const result = await setExtensionEnabled(input, { cwd: ctx.cwd, agentDir, settingsManager });
				reloadPending = true;
				return {
					content: [
						{
							type: "text",
							text: `${params.enabled ? "已启用" : "已禁用"} "${input.name ?? result.path}"（${result.path}）。本轮结束后自动 reload 生效。`,
						},
					],
					details: { path: result.path, enabled: result.enabled },
				};
			},
		});

		pi.registerCommand("plugin-reload", {
			description: "重新加载扩展/插件（模型改完启停后自动调用）",
			handler: async (_args, ctx) => {
				await ctx.reload();
				return;
			},
		});

		pi.on("agent_settled", () => {
			if (!reloadPending) return;
			reloadPending = false;
			pi.sendUserMessage("/plugin-reload", { expandPromptTemplates: true });
		});
	};
}

export default createPluginManagerExtension();
