/**
 * Standard pi API: version info and aggregated usage statistics across sessions.
 *
 * Totals use the same rules as AgentSession.getSessionStats(): usage entries,
 * compaction/branch-summary usage, assistant/tool-result usage, and tool-call
 * counts from assistant content.
 */

import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { getAgentDir, getPackageDir, VERSION } from "../../config.ts";
import { SessionManager } from "../session-manager.ts";
import { addUsageToTotals, createUsageTotals, type UsageTotals } from "../usage-totals.ts";

export interface VersionInfo {
	version: string;
	node: string;
	platform: string;
	arch: string;
	agentDir: string;
	packageDir: string;
}

export function getVersionInfo(): VersionInfo {
	return {
		version: VERSION,
		node: process.version,
		platform: process.platform,
		arch: process.arch,
		agentDir: getAgentDir(),
		packageDir: getPackageDir(),
	};
}

export interface AggregateStatsOptions {
	cwd?: string;
	sessionDir?: string;
	scope?: "cwd" | "all";
	since?: string;
}

export interface TokenTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

export interface ProviderStats {
	provider: string;
	tokens: TokenTotals;
	cost: number;
}

export interface AggregateStatsResult {
	sessions: { total: number; matched: number };
	messages: { user: number; assistant: number; toolCalls: number; toolResults: number; total: number };
	tokens: TokenTotals;
	cost: number;
	byProvider: ProviderStats[];
}

function toTokenTotals(totals: UsageTotals): TokenTotals {
	return {
		input: totals.input,
		output: totals.output,
		cacheRead: totals.cacheRead,
		cacheWrite: totals.cacheWrite,
		total: totals.input + totals.output + totals.cacheRead + totals.cacheWrite,
	};
}

export async function aggregateSessionStats(options: AggregateStatsOptions = {}): Promise<AggregateStatsResult> {
	const cwd = options.cwd ?? process.cwd();
	const infos =
		(options.scope ?? "cwd") === "all"
			? await SessionManager.listAll(options.sessionDir)
			: await SessionManager.list(cwd, options.sessionDir);
	const sinceMs = options.since ? Date.parse(options.since) : undefined;
	if (sinceMs !== undefined && Number.isNaN(sinceMs)) {
		throw new Error(`Invalid since timestamp: ${options.since}`);
	}

	const totals = createUsageTotals();
	const perProvider = new Map<string, UsageTotals>();
	let userMessages = 0;
	let assistantMessages = 0;
	let toolResults = 0;
	let totalMessages = 0;
	let toolCalls = 0;
	let matched = 0;

	const addProviderUsage = (provider: string | undefined, usage: Usage | undefined): void => {
		if (!provider || !usage) return;
		let bucket = perProvider.get(provider);
		if (!bucket) {
			bucket = createUsageTotals();
			perProvider.set(provider, bucket);
		}
		addUsageToTotals(bucket, usage);
	};

	for (const info of infos) {
		if (sinceMs !== undefined && info.modified.getTime() < sinceMs) continue;
		matched++;
		const entries = SessionManager.open(info.path).getEntries();
		for (const entry of entries) {
			if (entry.type === "usage") {
				addUsageToTotals(totals, entry.usage);
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(totals, entry.usage);
			}
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.usage) addUsageToTotals(totals, message.usage);
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistant = message as AssistantMessage;
				if (Array.isArray(assistant.content)) {
					toolCalls += assistant.content.filter((part) => part.type === "toolCall").length;
				}
				if (assistant.usage) {
					addUsageToTotals(totals, assistant.usage);
					addProviderUsage(assistant.provider, assistant.usage);
				}
			}
		}
	}

	return {
		sessions: { total: infos.length, matched },
		messages: {
			user: userMessages,
			assistant: assistantMessages,
			toolCalls,
			toolResults,
			total: totalMessages,
		},
		tokens: toTokenTotals(totals),
		cost: totals.cost,
		byProvider: [...perProvider.entries()]
			.map(([provider, bucket]) => ({
				provider,
				tokens: toTokenTotals(bucket),
				cost: bucket.cost,
			}))
			.sort((a, b) => b.tokens.total - a.tokens.total),
	};
}
