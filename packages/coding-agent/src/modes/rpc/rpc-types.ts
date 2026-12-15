/**
 * RPC protocol types for headless operation.
 *
 * Commands are sent as JSON lines on stdin.
 * Responses and events are emitted as JSON lines on stdout.
 */

import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ImageContent, Model } from "@earendil-works/pi-ai";
import type { PromptDisposition, QueuedInputDisposition, SessionStats } from "../../core/agent-session.ts";
import type { BackupManifest } from "../../core/api/backups.ts";
import type { CronJob, CronJobsResult } from "../../core/api/cron.ts";
import type { ExtensionsSnapshot, SetExtensionEnabledResult } from "../../core/api/extensions.ts";
import type { ReadLogsResult } from "../../core/api/logs.ts";
import type { McpServerSummary, McpServersResult, TestMcpServerResult } from "../../core/api/mcp.ts";
import type { PromptConfigResult, WritePromptConfigResult } from "../../core/api/prompt-config.ts";
import type {
	AgentProfile,
	DeleteProfileResult,
	ProfilesSnapshot,
	SetProfileResult,
} from "../../core/api/profiles.ts";
import type {
	ProvidersSnapshot,
	RemoveProviderResult,
	SaveProviderResult,
	SetProviderCredentialResult,
	TestProviderResult,
} from "../../core/api/providers.ts";
import type { ListSessionsResult } from "../../core/api/sessions.ts";
import type { SettingsSnapshot, UpdateSettingsResult } from "../../core/api/settings.ts";
import type { ListSkillsResult, ReadSkillFileResult, SaveSkillResult } from "../../core/api/skills.ts";
import type { AggregateStatsResult, VersionInfo } from "../../core/api/stats.ts";
import type { BashResult } from "../../core/bash-executor.ts";
import type { CompactionResult } from "../../core/compaction/index.ts";
import type { PackageUpdate } from "../../core/package-manager.ts";
import type { SessionEntry, SessionTreeNode } from "../../core/session-manager.ts";
import type { SourceInfo } from "../../core/source-info.ts";

// ============================================================================
// RPC Commands (stdin)
// ============================================================================

export type RpcCommand =
	// Prompting
	| { id?: string; type: "prompt"; message: string; images?: ImageContent[]; streamingBehavior?: "steer" | "followUp" }
	| { id?: string; type: "steer"; message: string; images?: ImageContent[] }
	| { id?: string; type: "follow_up"; message: string; images?: ImageContent[] }
	| { id?: string; type: "abort" }
	| { id?: string; type: "clear_queue" }
	| { id?: string; type: "new_session"; parentSession?: string }

	// State
	| { id?: string; type: "get_state" }

	// Model
	| { id?: string; type: "set_model"; provider: string; modelId: string }
	| { id?: string; type: "cycle_model" }
	| { id?: string; type: "get_available_models" }

	// Thinking
	| { id?: string; type: "set_thinking_level"; level: ThinkingLevel }
	| { id?: string; type: "cycle_thinking_level" }
	| { id?: string; type: "get_available_thinking_levels" }

	// Queue modes
	| { id?: string; type: "set_steering_mode"; mode: "all" | "one-at-a-time" }
	| { id?: string; type: "set_follow_up_mode"; mode: "all" | "one-at-a-time" }

	// Compaction
	| { id?: string; type: "compact"; customInstructions?: string }
	| { id?: string; type: "set_auto_compaction"; enabled: boolean }

	// Retry
	| { id?: string; type: "set_auto_retry"; enabled: boolean }
	| { id?: string; type: "abort_retry" }

	// Bash
	| { id?: string; type: "bash"; command: string; excludeFromContext?: boolean }
	| { id?: string; type: "abort_bash" }

	// Session
	| { id?: string; type: "get_session_stats" }
	| { id?: string; type: "export_html"; outputPath?: string }
	| { id?: string; type: "switch_session"; sessionPath: string }
	| { id?: string; type: "fork"; entryId: string }
	| { id?: string; type: "clone" }
	| { id?: string; type: "get_fork_messages" }
	| { id?: string; type: "get_entries"; since?: string }
	| { id?: string; type: "get_tree" }
	| { id?: string; type: "get_last_assistant_text" }
	| { id?: string; type: "set_session_name"; name: string }

	// Messages
	| { id?: string; type: "get_messages" }

	// Commands (available for invocation via prompt)
	| { id?: string; type: "get_commands" }

	// =================================================================
	// Standard pi API: sessions
	// =================================================================
	| {
			id?: string;
			type: "list_sessions";
			cwd?: string;
			sessionDir?: string;
			scope?: "cwd" | "all";
			limit?: number;
			offset?: number;
	  }
	| { id?: string; type: "rename_session"; sessionPath: string; name: string }
	| { id?: string; type: "delete_session"; sessionPath: string }

	// Standard pi API: settings
	| { id?: string; type: "get_settings" }
	| { id?: string; type: "update_settings"; scope?: "user" | "project"; patch: Record<string, unknown> }

	// Standard pi API: providers
	| { id?: string; type: "get_providers" }
	| { id?: string; type: "save_provider"; provider: { id: string; [key: string]: unknown }; scope?: "user" }
	| { id?: string; type: "delete_provider"; providerId: string }
	| { id?: string; type: "test_provider"; providerId: string; modelId?: string; prompt?: string }
	| { id?: string; type: "set_default_model"; provider: string; modelId: string }
	| { id?: string; type: "set_provider_credential"; providerId: string; apiKey?: string }

	// Standard pi API: tools
	| { id?: string; type: "get_tools" }
	| {
			id?: string;
			type: "set_active_tools";
			add?: string[];
			remove?: string[];
			tools?: string[];
			persist?: boolean;
	  }

	// Standard pi API: skills
	| { id?: string; type: "get_skills"; cwd?: string }
	| { id?: string; type: "read_skill_file"; name: string; file?: string }
	| {
			id?: string;
			type: "save_skill";
			name: string;
			files?: Array<{ path: string; content: string }>;
			content?: string;
			scope?: "user" | "project";
			reload?: boolean;
	  }
	| { id?: string; type: "delete_skill"; name: string; scope?: "user" | "project"; reload?: boolean }

	// Standard pi API: extensions and packages
	| { id?: string; type: "get_extensions"; cwd?: string }
	| {
			id?: string;
			type: "set_extension_enabled";
			name?: string;
			path?: string;
			enabled: boolean;
			scope?: "user" | "project";
	  }
	| { id?: string; type: "reload_resources"; reloadExtensions?: boolean }
	| { id?: string; type: "install_package"; source: string; scope?: "user" | "project" }
	| { id?: string; type: "remove_package"; source: string; scope?: "user" | "project" }
	| { id?: string; type: "update_packages"; source?: string }
	| { id?: string; type: "check_package_updates" }

	// Standard pi API: MCP servers
	| { id?: string; type: "get_mcp_servers"; cwd?: string }
	| {
			id?: string;
			type: "save_mcp_server";
			name: string;
			config: Record<string, unknown>;
			scope?: "user" | "project";
	  }
	| { id?: string; type: "delete_mcp_server"; name: string; scope?: "user" | "project" }
	| {
			id?: string;
			type: "set_mcp_server_enabled";
			name: string;
			enabled: boolean;
			scope?: "user" | "project";
	  }
	| { id?: string; type: "test_mcp_server"; name?: string; config?: Record<string, unknown> }

	// Standard pi API: prompt layers
	| { id?: string; type: "get_prompt_config"; cwd?: string }
	| {
			id?: string;
			type: "set_prompt_config";
			scope: "user" | "project";
			systemPrompt?: string | null;
			appendSystemPrompt?: string | null;
	  }

	// Standard pi API: agent profiles (settings.json -> profiles)
	| { id?: string; type: "get_profiles"; cwd?: string }
	| {
			id?: string;
			type: "set_profile";
			name: string;
			profile: AgentProfile;
			scope?: "user" | "project";
			cwd?: string;
	  }
	| { id?: string; type: "delete_profile"; name: string; scope?: "user" | "project"; cwd?: string }

	// Standard pi API: stats, diagnostics, logs, backups
	| { id?: string; type: "get_version" }
	| { id?: string; type: "get_stats"; cwd?: string; scope?: "cwd" | "all"; since?: string }
	| { id?: string; type: "get_diagnostics"; cwd?: string }
	| { id?: string; type: "get_logs"; source?: "webui" | "debug" | "cron"; lines?: number; since?: string }
	| { id?: string; type: "get_cron_jobs"; kind?: string }
	| { id?: string; type: "save_cron_job"; job: Record<string, unknown> }
	| { id?: string; type: "delete_cron_job"; jobId: string }
	| { id?: string; type: "run_cron_job"; jobId: string }
	| { id?: string; type: "list_backups" }
	| { id?: string; type: "create_backup"; includes?: string[]; note?: string }
	| { id?: string; type: "restore_backup"; name: string }
	| { id?: string; type: "delete_backup"; name: string };

// ============================================================================
// RPC Slash Command (for get_commands response)
// ============================================================================

/** A command available for invocation via prompt */
export interface RpcSlashCommand {
	/** Command name (without leading slash) */
	name: string;
	/** Human-readable description */
	description?: string;
	/** What kind of command this is */
	source: "extension" | "prompt" | "skill";
	/** Source metadata for the owning resource */
	sourceInfo: SourceInfo;
}

// ============================================================================
// RPC State
// ============================================================================

export interface RpcSessionState {
	model?: Model<any>;
	thinkingLevel: ThinkingLevel;
	isStreaming: boolean;
	isCompacting: boolean;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	sessionFile?: string;
	sessionId: string;
	sessionName?: string;
	autoCompactionEnabled: boolean;
	messageCount: number;
	pendingMessageCount: number;
}

/** Aggregated diagnostics returned by `get_diagnostics`. */
export interface RpcDiagnostics {
	runtime: Array<{ type: string; message: string }>;
	extensions: {
		errors: Array<{ path: string; error: string }>;
		warnings: Array<{ path: string; warning: string }>;
	};
	resources: {
		skills: Array<{ type: string; message: string; path?: string }>;
	};
	session: { modelFallbackMessage?: string };
	settings: { errors: Array<{ scope: string; message: string; path?: string }> };
}

// ============================================================================
// RPC Responses (stdout)
// ============================================================================

// Success responses with data
export type RpcResponse =
	// Prompting
	| { id?: string; type: "response"; command: "prompt"; success: true; data: { disposition: PromptDisposition } }
	| { id?: string; type: "response"; command: "steer"; success: true; data: { disposition: QueuedInputDisposition } }
	| {
			id?: string;
			type: "response";
			command: "follow_up";
			success: true;
			data: { disposition: QueuedInputDisposition };
	  }
	| { id?: string; type: "response"; command: "abort"; success: true }
	| {
			id?: string;
			type: "response";
			command: "clear_queue";
			success: true;
			data: { steering: string[]; followUp: string[] };
	  }
	| { id?: string; type: "response"; command: "new_session"; success: true; data: { cancelled: boolean } }

	// State
	| { id?: string; type: "response"; command: "get_state"; success: true; data: RpcSessionState }

	// Model
	| {
			id?: string;
			type: "response";
			command: "set_model";
			success: true;
			data: Model<any>;
	  }
	| {
			id?: string;
			type: "response";
			command: "cycle_model";
			success: true;
			data: { model: Model<any>; thinkingLevel: ThinkingLevel; isScoped: boolean } | null;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_available_models";
			success: true;
			data: { models: Model<any>[] };
	  }

	// Thinking
	| { id?: string; type: "response"; command: "set_thinking_level"; success: true }
	| {
			id?: string;
			type: "response";
			command: "cycle_thinking_level";
			success: true;
			data: { level: ThinkingLevel } | null;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_available_thinking_levels";
			success: true;
			data: { levels: ThinkingLevel[] };
	  }

	// Queue modes
	| { id?: string; type: "response"; command: "set_steering_mode"; success: true }
	| { id?: string; type: "response"; command: "set_follow_up_mode"; success: true }

	// Compaction
	| { id?: string; type: "response"; command: "compact"; success: true; data: CompactionResult }
	| { id?: string; type: "response"; command: "set_auto_compaction"; success: true }

	// Retry
	| { id?: string; type: "response"; command: "set_auto_retry"; success: true }
	| { id?: string; type: "response"; command: "abort_retry"; success: true }

	// Bash
	| { id?: string; type: "response"; command: "bash"; success: true; data: BashResult }
	| { id?: string; type: "response"; command: "abort_bash"; success: true }

	// Session
	| { id?: string; type: "response"; command: "get_session_stats"; success: true; data: SessionStats }
	| { id?: string; type: "response"; command: "export_html"; success: true; data: { path: string } }
	| { id?: string; type: "response"; command: "switch_session"; success: true; data: { cancelled: boolean } }
	| { id?: string; type: "response"; command: "fork"; success: true; data: { text: string; cancelled: boolean } }
	| { id?: string; type: "response"; command: "clone"; success: true; data: { cancelled: boolean } }
	| {
			id?: string;
			type: "response";
			command: "get_fork_messages";
			success: true;
			data: { messages: Array<{ entryId: string; text: string }> };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_entries";
			success: true;
			data: { entries: SessionEntry[]; leafId: string | null };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_tree";
			success: true;
			data: { tree: SessionTreeNode[]; leafId: string | null };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_last_assistant_text";
			success: true;
			data: { text: string | null };
	  }
	| { id?: string; type: "response"; command: "set_session_name"; success: true }

	// Messages
	| { id?: string; type: "response"; command: "get_messages"; success: true; data: { messages: AgentMessage[] } }

	// Commands
	| {
			id?: string;
			type: "response";
			command: "get_commands";
			success: true;
			data: { commands: RpcSlashCommand[] };
	  }

	// Standard pi API: sessions
	| { id?: string; type: "response"; command: "list_sessions"; success: true; data: ListSessionsResult }
	| {
			id?: string;
			type: "response";
			command: "rename_session";
			success: true;
			data: { sessionPath: string; name: string };
	  }
	| {
			id?: string;
			type: "response";
			command: "delete_session";
			success: true;
			data: { deleted: true; sessionPath: string };
	  }

	// Standard pi API: settings
	| { id?: string; type: "response"; command: "get_settings"; success: true; data: SettingsSnapshot }
	| { id?: string; type: "response"; command: "update_settings"; success: true; data: UpdateSettingsResult }

	// Standard pi API: providers
	| { id?: string; type: "response"; command: "get_providers"; success: true; data: ProvidersSnapshot }
	| { id?: string; type: "response"; command: "save_provider"; success: true; data: SaveProviderResult }
	| { id?: string; type: "response"; command: "delete_provider"; success: true; data: RemoveProviderResult }
	| { id?: string; type: "response"; command: "test_provider"; success: true; data: TestProviderResult }
	| {
			id?: string;
			type: "response";
			command: "set_default_model";
			success: true;
			data: { provider: string; modelId: string };
	  }
	| {
			id?: string;
			type: "response";
			command: "set_provider_credential";
			success: true;
			data: SetProviderCredentialResult;
	  }

	// Standard pi API: tools
	| {
			id?: string;
			type: "response";
			command: "get_tools";
			success: true;
			data: {
				tools: Array<{
					name: string;
					description: string;
					active: boolean;
					callable: boolean;
					source?: SourceInfo;
					exposure?: string;
					annotations?: unknown;
				}>;
				active: string[];
			};
	  }
	| {
			id?: string;
			type: "response";
			command: "set_active_tools";
			success: true;
			data: { active: string[]; persisted: boolean };
	  }

	// Standard pi API: skills
	| { id?: string; type: "response"; command: "get_skills"; success: true; data: ListSkillsResult }
	| { id?: string; type: "response"; command: "read_skill_file"; success: true; data: ReadSkillFileResult }
	| { id?: string; type: "response"; command: "save_skill"; success: true; data: SaveSkillResult }
	| { id?: string; type: "response"; command: "delete_skill"; success: true; data: { deleted: true } }

	// Standard pi API: extensions and packages
	| { id?: string; type: "response"; command: "get_extensions"; success: true; data: ExtensionsSnapshot }
	| {
			id?: string;
			type: "response";
			command: "set_extension_enabled";
			success: true;
			data: SetExtensionEnabledResult;
	  }
	| {
			id?: string;
			type: "response";
			command: "reload_resources";
			success: true;
			data: { reloaded: true; diagnostics: Array<{ type: string; message: string; path?: string }> };
	  }
	| {
			id?: string;
			type: "response";
			command: "install_package";
			success: true;
			data: { source: string; installedPath?: string; settings: unknown };
	  }
	| {
			id?: string;
			type: "response";
			command: "remove_package";
			success: true;
			data: { removed: boolean; source: string };
	  }
	| { id?: string; type: "response"; command: "update_packages"; success: true; data: { updated: string[] } }
	| {
			id?: string;
			type: "response";
			command: "check_package_updates";
			success: true;
			data: { updates: PackageUpdate[] };
	  }

	// Standard pi API: MCP servers
	| { id?: string; type: "response"; command: "get_mcp_servers"; success: true; data: McpServersResult }
	| { id?: string; type: "response"; command: "save_mcp_server"; success: true; data: McpServerSummary }
	| {
			id?: string;
			type: "response";
			command: "delete_mcp_server";
			success: true;
			data: { deleted: true; name: string };
	  }
	| {
			id?: string;
			type: "response";
			command: "set_mcp_server_enabled";
			success: true;
			data: McpServerSummary;
	  }
	| { id?: string; type: "response"; command: "test_mcp_server"; success: true; data: TestMcpServerResult }

	// Standard pi API: prompt layers
	| { id?: string; type: "response"; command: "get_prompt_config"; success: true; data: PromptConfigResult }
	| {
			id?: string;
			type: "response";
			command: "set_prompt_config";
			success: true;
			data: WritePromptConfigResult;
	  }

	// Standard pi API: agent profiles (settings.json -> profiles)
	| { id?: string; type: "response"; command: "get_profiles"; success: true; data: ProfilesSnapshot }
	| { id?: string; type: "response"; command: "set_profile"; success: true; data: SetProfileResult }
	| { id?: string; type: "response"; command: "delete_profile"; success: true; data: DeleteProfileResult }

	// Standard pi API: stats, diagnostics, logs, backups
	| { id?: string; type: "response"; command: "get_version"; success: true; data: VersionInfo }
	| { id?: string; type: "response"; command: "get_stats"; success: true; data: AggregateStatsResult }
	| { id?: string; type: "response"; command: "get_diagnostics"; success: true; data: RpcDiagnostics }
	| { id?: string; type: "response"; command: "get_logs"; success: true; data: ReadLogsResult }
	| { id?: string; type: "response"; command: "get_cron_jobs"; success: true; data: CronJobsResult }
	| { id?: string; type: "response"; command: "save_cron_job"; success: true; data: { job: CronJob } }
	| {
			id?: string;
			type: "response";
			command: "delete_cron_job";
			success: true;
			data: { deleted: true; id: string };
	  }
	| {
			id?: string;
			type: "response";
			command: "run_cron_job";
			success: true;
			data: { started: true; id: string };
	  }
	| {
			id?: string;
			type: "response";
			command: "list_backups";
			success: true;
			data: { backups: BackupManifest[] };
	  }
	| {
			id?: string;
			type: "response";
			command: "create_backup";
			success: true;
			data: { backup: BackupManifest };
	  }
	| {
			id?: string;
			type: "response";
			command: "restore_backup";
			success: true;
			data: { restored: string[]; restartRequired: true; safetyBackup: string };
	  }
	| {
			id?: string;
			type: "response";
			command: "delete_backup";
			success: true;
			data: { deleted: true; name: string };
	  }

	// Error response (any command can fail)
	| { id?: string; type: "response"; command: string; success: false; error: string };

// ============================================================================
// Extension UI Events (stdout)
// ============================================================================

/** Emitted when an extension needs user input */
export type RpcExtensionUIRequest =
	| { type: "extension_ui_request"; id: string; method: "select"; title: string; options: string[]; timeout?: number }
	| { type: "extension_ui_request"; id: string; method: "confirm"; title: string; message: string; timeout?: number }
	| {
			type: "extension_ui_request";
			id: string;
			method: "input";
			title: string;
			placeholder?: string;
			timeout?: number;
	  }
	| { type: "extension_ui_request"; id: string; method: "editor"; title: string; prefill?: string }
	| {
			type: "extension_ui_request";
			id: string;
			method: "notify";
			message: string;
			notifyType?: "info" | "warning" | "error";
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setStatus";
			statusKey: string;
			statusText: string | undefined;
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setWidget";
			widgetKey: string;
			widgetLines: string[] | undefined;
			widgetPlacement?: "aboveEditor" | "belowEditor";
	  }
	| { type: "extension_ui_request"; id: string; method: "setTitle"; title: string }
	| { type: "extension_ui_request"; id: string; method: "set_editor_text"; text: string };

// ============================================================================
// Extension UI Commands (stdin)
// ============================================================================

/** Response to an extension UI request */
export type RpcExtensionUIResponse =
	| { type: "extension_ui_response"; id: string; value: string }
	| { type: "extension_ui_response"; id: string; confirmed: boolean }
	| { type: "extension_ui_response"; id: string; cancelled: true };

// ============================================================================
// Helper type for extracting command types
// ============================================================================

export type RpcCommandType = RpcCommand["type"];
