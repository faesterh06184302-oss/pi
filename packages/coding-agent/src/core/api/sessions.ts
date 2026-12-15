/**
 * Standard pi API: session listing, renaming and deletion.
 *
 * Listing reuses SessionManager.list/listAll; rename writes a session_info entry
 * through SessionManager.open so the file stays a valid pi session.
 */

import { existsSync, unlinkSync } from "node:fs";
import { pathsEqual } from "../../utils/paths.ts";
import { type SessionInfo, SessionManager } from "../session-manager.ts";

export interface SessionSummary {
	id: string;
	path: string;
	cwd: string;
	name?: string;
	parentSessionPath?: string;
	created: string;
	modified: string;
	messageCount: number;
	firstMessage: string;
}

export interface ListSessionsOptions {
	cwd?: string;
	sessionDir?: string;
	scope?: "cwd" | "all";
	limit?: number;
	offset?: number;
}

export interface ListSessionsResult {
	sessions: SessionSummary[];
	total: number;
	nextOffset?: number;
}

function toSummary(info: SessionInfo): SessionSummary {
	return {
		id: info.id,
		path: info.path,
		cwd: info.cwd,
		...(info.name !== undefined ? { name: info.name } : {}),
		...(info.parentSessionPath !== undefined ? { parentSessionPath: info.parentSessionPath } : {}),
		created: info.created.toISOString(),
		modified: info.modified.toISOString(),
		messageCount: info.messageCount,
		firstMessage: info.firstMessage,
	};
}

export async function listSessions(options: ListSessionsOptions = {}): Promise<ListSessionsResult> {
	const cwd = options.cwd ?? process.cwd();
	const scope = options.scope ?? "cwd";
	let infos: SessionInfo[];
	if (scope === "all") {
		infos = await SessionManager.listAll(options.sessionDir);
	} else {
		infos = await SessionManager.list(cwd, options.sessionDir);
	}
	const total = infos.length;
	const offset = Math.max(0, Math.trunc(options.offset ?? 0));
	const limit = options.limit === undefined ? total : Math.max(0, Math.trunc(options.limit));
	const page = infos.slice(offset, offset + limit);
	const nextOffset = offset + page.length < total ? offset + page.length : undefined;
	return {
		sessions: page.map(toSummary),
		total,
		...(nextOffset !== undefined ? { nextOffset } : {}),
	};
}

export function renameSession(sessionPath: string, name: string): { sessionPath: string; name: string } {
	const trimmed = name.trim();
	if (!trimmed) throw new Error("Session name cannot be empty");
	if (!existsSync(sessionPath)) throw new Error(`Session file not found: ${sessionPath}`);
	const manager = SessionManager.open(sessionPath);
	manager.appendSessionInfo(trimmed);
	return { sessionPath, name: trimmed };
}

export function deleteSessionFile(sessionPath: string, options: { activeSessionFile?: string } = {}): void {
	if (!existsSync(sessionPath)) throw new Error(`Session file not found: ${sessionPath}`);
	if (options.activeSessionFile && pathsEqual(sessionPath, options.activeSessionFile)) {
		throw new Error("Cannot delete the active session");
	}
	unlinkSync(sessionPath);
}
