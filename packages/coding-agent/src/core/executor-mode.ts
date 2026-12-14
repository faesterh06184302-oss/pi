/**
 * Executor mode — chat / work 双执行模式（pi 本体一等能力）。
 *
 * 一行话：模式只做两件事——这轮声明哪些工具、这轮贴哪段人设。别处一概不动。
 *
 * 两种模式的语义：
 *   chat  对话优先：隐藏写入/自我委派类工具，保留只读 bash 与派单出口（exec_task）；
 *   work  执行优先：全量工具，隐藏 exec_task（自己派给自己只会绕一圈）。
 *
 * 工具面的另一层可调：`~/.pi/agent/executor-tools.json` 里的 {chat:[],work:[]}
 * 是「该模式额外隐藏」的名字/通配，运行期可改（API: setExecutorTools）。
 *
 * 默认 off：不动既有部署的工具面。设置方式（优先级从低到高）：
 *   1. `~/.pi/agent/executor-mode.json` 的 {mode}（常驻默认，HTTP/脚本可写）
 *   2. `PI_EXECUTOR_MODE` 环境变量
 *   3. `--executor-mode` 启动参数（写进环境变量）
 *   4. 会话内 `setExecutorMode()`（模型工具 / 斜杠命令）
 */
import { readFileSync, writeFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EXECUTOR_MODES = ["chat", "work"] as const;
export type ExecutorMode = "off" | (typeof EXECUTOR_MODES)[number];

type ModeSpec = { hide: string[]; section: string };

const SPECS: Record<"chat" | "work", ModeSpec> = {
	chat: {
		// 只读 bash 保留；门禁在扩展层（executor-mode 扩展的 tool_call 钩子）。
		hide: ["write", "edit", "subagent", "subagent_fork", "subagent_supervisor", "code_exec", "code_execute"],
		section: [
			"你现在处于 chat（对话）模式：说话优先，不要假装能改文件。",
			"bash 可用但只读（ls/cat/grep/git status 一类）；写文件、改系统、装包、跑脚本会用工具层的只读门禁挡掉。",
			"write / edit / subagent 本轮没有被声明。要写文件、改配置、跑有副作用的命令时二选一：",
			"  1) 用 exec_task 把活派给执行通道；",
			"  2) 用 executor_mode 工具（或 /mode work）把会话切到 work，下一轮起你直接拥有全量工具。",
			"禁止声称已经改完——chat 的 bash 写不了文件。",
		].join("\n"),
	},
	work: {
		hide: ["exec_task"],
		section: [
			"你现在处于 work（执行）模式：手上是全量工具（读写文件、跑命令、子代理）。",
			"派给你的活直接做完，不要往外派（exec_task 本轮已隐藏）。",
			"交付标准：先动手，后汇报；报告事实与命令输出，不复述任务本身。",
			"改完要验证（跑测试 / 读回文件 / 看命令退出码），验证不过就说不过。",
		].join("\n"),
	},
};

const agentDir = (): string => process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const toolsPath = (): string => join(agentDir(), "executor-tools.json");
const catalogPath = (): string => join(agentDir(), "executor-catalog.json");

export function normalizeExecutorMode(value: unknown): ExecutorMode {
	if (typeof value !== "string") return "off";
	const v = value.trim().toLowerCase();
	if (v === "" || v === "off" || v === "none" || v === "0") return "off";
	if (v === "chat" || v === "conversation") return "chat";
	if (v === "work" || v === "worker") return "work";
	return "off";
}

/** 常驻默认：文件里的 mode（脚本/运维可直接写文件，不用重启)。 */
export function defaultExecutorMode(): ExecutorMode {
	try {
		return normalizeExecutorMode(JSON.parse(readFileSync(join(agentDir(), "executor-mode.json"), "utf8"))?.mode);
	} catch {
		return "off";
	}
}

export function initialExecutorMode(): ExecutorMode {
	const env = process.env.PI_EXECUTOR_MODE;
	return normalizeExecutorMode(env !== undefined && env !== "" ? env : defaultExecutorMode());
}

function matches(pattern: string, name: string): boolean {
	if (pattern === "*") return true;
	if (pattern.endsWith("*")) return name.startsWith(pattern.slice(0, -1));
	return pattern === name;
}

function extraHidden(): string[] {
	const raw = process.env.PI_EXECUTOR_HIDE;
	return typeof raw === "string" && raw.trim() ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

type ToolOverrides = Partial<Record<"chat" | "work", string[]>>;
let overrideCache: { path: string; mtime: number; data: ToolOverrides } = { path: "", mtime: 0, data: {} };

/** 运行期工具启停：{ chat: [...], work: [...] }，每项是"该模式额外隐藏"。 */
export function readToolOverrides(): ToolOverrides {
	const p = toolsPath();
	try {
		const st = statSync(p);
		if (overrideCache.path === p && overrideCache.mtime === st.mtimeMs) return overrideCache.data;
		const data = (JSON.parse(readFileSync(p, "utf8")) ?? {}) as ToolOverrides;
		overrideCache = { path: p, mtime: st.mtimeMs, data };
		return data;
	} catch {
		return overrideCache.data ?? {};
	}
}

export function hiddenForMode(mode: "chat" | "work"): string[] {
	return [...(SPECS[mode]?.hide ?? []), ...(readToolOverrides()[mode] ?? []), ...extraHidden()];
}

export type ExecutorMatrix = {
	mode: ExecutorMode;
	modes: readonly string[];
	all: string[];
	per: Record<"chat" | "work", { visible: string[]; hidden: string[] }>;
	shared: string[];
	exclusive: Record<"chat" | "work", string[]>;
	overrides: ToolOverrides;
};

/** 工具矩阵：全集 / 每模式可见与隐藏 / 共同启用 / 各自独有。 */
export function executorMatrix(session: { getAllTools?: () => Array<{ name: string } | string>; executorMode?: ExecutorMode }): ExecutorMatrix {
	const list = typeof session?.getAllTools === "function" ? session.getAllTools() : [];
	const all = list.map((t) => (typeof t === "string" ? t : t.name)).sort();
	const per = {} as ExecutorMatrix["per"];
	for (const mode of EXECUTOR_MODES) {
		const hidden = hiddenForMode(mode);
		const visible = all.filter((name) => !hidden.some((p) => matches(p, name)));
		const vis = new Set(visible);
		per[mode] = { visible, hidden: all.filter((n) => !vis.has(n)) };
	}
	const shared = per.chat.visible.filter((n) => per.work.visible.includes(n));
	const sh = new Set(shared);
	return {
		mode: session?.executorMode ?? "off",
		modes: EXECUTOR_MODES,
		all,
		per,
		shared,
		exclusive: {
			chat: per.chat.visible.filter((n) => !sh.has(n)),
			work: per.work.visible.filter((n) => !sh.has(n)),
		},
		overrides: readToolOverrides(),
	};
}

/** 运行时启停：add = 启用（从"额外隐藏"里去掉），remove = 关闭（加进去）。 */
export function setExecutorTools(
	mode: unknown,
	add?: string[],
	remove?: string[],
): { ok: boolean; error?: string; overrides?: ToolOverrides } {
	const m = normalizeExecutorMode(mode);
	if (m !== "chat" && m !== "work") return { ok: false, error: 'mode must be "chat" or "work"' };
	const p = toolsPath();
	let cur: ToolOverrides = {};
	try {
		cur = (JSON.parse(readFileSync(p, "utf8")) ?? {}) as ToolOverrides;
	} catch {
		cur = {};
	}
	const list = new Set(Array.isArray(cur[m]) ? cur[m] : []);
	for (const name of add ?? []) list.delete(String(name));
	for (const name of remove ?? []) list.add(String(name));
	cur[m] = [...list].sort();
	try {
		const tmp = `${p}.tmp.${process.pid}`;
		writeFileSync(tmp, `${JSON.stringify(cur, null, 2)}\n`, "utf8");
		renameSync(tmp, p);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	overrideCache = { path: "", mtime: 0, data: {} };
	return { ok: true, overrides: cur };
}

let catalogSignature = "";

/** 把矩阵快照写到 ~/.pi/agent/executor-catalog.json（内容变了才写，供外部只读查询）。 */
export function syncExecutorCatalog(session: {
	getAllTools?: () => Array<{ name: string } | string>;
	executorMode?: ExecutorMode;
}): ExecutorMatrix | null {
	try {
		const matrix = executorMatrix(session);
		const signature = JSON.stringify({
			all: matrix.all,
			per: matrix.per,
			shared: matrix.shared,
			exclusive: matrix.exclusive,
			overrides: matrix.overrides,
		});
		if (signature === catalogSignature) return matrix;
		catalogSignature = signature;
		const p = catalogPath();
		const tmp = `${p}.tmp.${process.pid}`;
		writeFileSync(tmp, `${JSON.stringify({ ...matrix, updated_at: new Date().toISOString() }, null, 2)}\n`, "utf8");
		renameSync(tmp, p);
		return matrix;
	} catch {
		return null;
	}
}

export type ExecutorModeHost = { executorMode?: ExecutorMode };

/**
 * 每轮裁定：改 options.selectedTools 与 options.sections.executor。
 *
 * 调用点在 emitBeforeAgentStart 之后：模式是部署级约束，优先于扩展的改写。
 * 只做减法——加法由 CLI/白名单负责，模式不能绕过 allowedTools。
 */
export function applyExecutorMode(host: ExecutorModeHost, options: Record<string, any>): ExecutorMode {
	const mode = host?.executorMode ?? "off";
	if (!options || typeof options !== "object") return mode;
	if (mode === "off") return "off";
	const spec = SPECS[mode];
	if (!spec) return "off";
	const hidden = hiddenForMode(mode);
	const current: string[] = Array.isArray(options.selectedTools) ? options.selectedTools : [];
	if (hidden.length > 0 && current.length > 0) {
		const kept = current.filter((name) => !hidden.some((pattern) => matches(pattern, name)));
		// 宁可给多了，也不给空：全被裁掉说明模式表/白名单配错了，留着让人看得见。
		if (kept.length > 0) options.selectedTools = kept;
	}
	if (spec.section) {
		const sections = options.sections && typeof options.sections === "object" ? options.sections : {};
		options.sections = { ...sections, executor: spec.section };
	}
	return mode;
}
