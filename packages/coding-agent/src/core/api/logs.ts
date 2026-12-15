/**
 * Standard pi API: read recent log lines from known pi/WebUI log files.
 *
 * Bounded tail read: only the last `lines` (max 2000) of a source are returned,
 * and no file larger than 4 MiB is read whole.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../../config.ts";

const MAX_READ_BYTES = 4 * 1024 * 1024;

export interface ReadLogsInput {
	source?: "webui" | "debug" | "cron";
	lines?: number;
	since?: string;
}

export interface LogLine {
	timestamp?: string;
	level?: string;
	text: string;
}

export interface ReadLogsResult {
	source: string;
	path?: string;
	lines: LogLine[];
	truncated: boolean;
}

function resolveLogPath(source: string, agentDir: string): string | undefined {
	switch (source) {
		case "webui":
			return join(agentDir, "webui", "server.log");
		case "debug":
			return join(agentDir, "debug-api.log");
		case "cron": {
			const dir = join(agentDir, "cron");
			if (!existsSync(dir)) return undefined;
			const logs = readdirSync(dir)
				.filter((file) => file.endsWith(".log"))
				.map((file) => ({ file, mtime: statSync(join(dir, file)).mtimeMs }))
				.sort((a, b) => b.mtime - a.mtime);
			return logs[0] ? join(dir, logs[0].file) : undefined;
		}
		default:
			return undefined;
	}
}

const TIMESTAMP_PREFIX = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\s+(.*)$/;
const LEVEL_PREFIX = /^\[?(DEBUG|INFO|WARN|WARNING|ERROR|TRACE)\]?[:\s]+/i;

function parseLine(raw: string): LogLine {
	let rest = raw;
	let timestamp: string | undefined;
	const tsMatch = rest.match(TIMESTAMP_PREFIX);
	if (tsMatch) {
		timestamp = tsMatch[1];
		rest = tsMatch[2];
	}
	let level: string | undefined;
	const levelMatch = rest.match(LEVEL_PREFIX);
	if (levelMatch) {
		level = levelMatch[1].toUpperCase();
		rest = rest.slice(levelMatch[0].length);
	}
	return {
		...(timestamp ? { timestamp } : {}),
		...(level ? { level } : {}),
		text: rest,
	};
}

export function readLogs(input: ReadLogsInput = {}, options: { agentDir?: string } = {}): ReadLogsResult {
	const source = input.source ?? "webui";
	const agentDir = options.agentDir ?? getAgentDir();
	const path = resolveLogPath(source, agentDir);
	if (!path || !existsSync(path)) return { source, lines: [], truncated: false };
	const stats = statSync(path);
	const truncated = stats.size > MAX_READ_BYTES;
	const content = readFileSync(path, "utf-8");
	const tail = truncated ? content.slice(content.length - MAX_READ_BYTES) : content;
	const allLines = tail.split(/\r?\n/);
	if (tail.length > 0 && tail.endsWith("\n")) allLines.pop();
	const limit = Math.min(Math.max(1, Math.trunc(input.lines ?? 200)), 2000);
	const selected = allLines.slice(-limit);
	const sinceMs = input.since ? Date.parse(input.since) : undefined;
	const lines = selected.map(parseLine).filter((line) => {
		if (sinceMs === undefined || Number.isNaN(sinceMs)) return true;
		if (!line.timestamp) return true;
		return Date.parse(line.timestamp) >= sinceMs;
	});
	return { source, path, lines, truncated };
}
