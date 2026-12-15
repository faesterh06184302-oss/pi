/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: AgentSessionEvent objects streamed as they occur
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */

import * as crypto from "node:crypto";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { createBackup, deleteBackup, listBackups, restoreBackup } from "../../core/api/backups.ts";
import { deleteCronJob, listCronJobs, runCronJob, saveCronJob } from "../../core/api/cron.ts";
import {
	checkPackageUpdates,
	installPackage,
	listExtensionsSnapshot,
	removePackage,
	setExtensionEnabled,
	updatePackages,
} from "../../core/api/extensions.ts";
import { readLogs } from "../../core/api/logs.ts";
import {
	readMcpConfig,
	removeMcpServer,
	setMcpServerEnabled,
	testMcpServer,
	writeMcpServer,
} from "../../core/api/mcp.ts";
import { readPromptConfig, writePromptConfig } from "../../core/api/prompt-config.ts";
import { deleteProfile, getProfiles, setProfile } from "../../core/api/profiles.ts";
import {
	listProvidersSnapshot,
	removeProviderConfig,
	saveProviderConfig,
	setDefaultModel,
	setProviderCredential,
	testProvider,
} from "../../core/api/providers.ts";
import { deleteSessionFile, listSessions, renameSession } from "../../core/api/sessions.ts";
import { getSettingsSnapshot, updateSettings } from "../../core/api/settings.ts";
import { deleteSkill, listSkills, readSkillFile, saveSkill } from "../../core/api/skills.ts";
import { aggregateSessionStats, getVersionInfo } from "../../core/api/stats.ts";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	WorkingIndicatorOptions,
} from "../../core/extensions/index.ts";
import {
	flushRawStdout,
	takeOverStdout,
	waitForRawStdoutBackpressure,
	writeRawStdout,
} from "../../core/output-guard.ts";
import { isToolModifier } from "../../core/settings-manager.ts";
import { killTrackedDetachedChildren } from "../../utils/shell.ts";
import { writeDiagnosticsToStderr } from "../diagnostics-stderr.ts";
import { type Theme, theme } from "../interactive/theme/theme.ts";
import { toJsonEvent } from "../json-event.ts";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.ts";
import type {
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcResponse,
	RpcSessionState,
	RpcSlashCommand,
} from "./rpc-types.ts";

// Re-export types for consumers
export type {
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcResponse,
	RpcSessionState,
} from "./rpc-types.ts";

/**
 * Run in RPC mode.
 * Listens for JSON commands on stdin, outputs events and responses on stdout.
 */
export async function runRpcMode(runtimeHost: AgentSessionRuntime): Promise<never> {
	takeOverStdout();
	let session = runtimeHost.session;
	let unsubscribe: (() => void) | undefined;
	let unsubscribeBackpressure: (() => void) | undefined;

	const output = (obj: RpcResponse | RpcExtensionUIRequest | object) => {
		writeRawStdout(serializeJsonLine(obj));
	};

	const success = <T extends RpcCommand["type"]>(
		id: string | undefined,
		command: T,
		data?: object | null,
	): RpcResponse => {
		if (data === undefined) {
			return { id, type: "response", command, success: true } as RpcResponse;
		}
		return { id, type: "response", command, success: true, data } as RpcResponse;
	};

	const error = (id: string | undefined, command: string, message: string): RpcResponse => {
		return { id, type: "response", command, success: false, error: message };
	};

	// Pending extension UI requests waiting for response
	const pendingExtensionRequests = new Map<
		string,
		{ resolve: (value: any) => void; reject: (error: Error) => void }
	>();

	// Extension shutdown requests (ctx.shutdown()) wait until input is attached, no command is
	// being handled, and the session is idle. See checkShutdownRequested().
	let shutdownRequested = false;
	let shuttingDown = false;
	let inputReady = false;
	let activeCommands = 0;
	// SIGTERM/SIGHUP received so far. Only a repeated signal forces exit during shutdown.
	let signalCount = 0;

	/** Helper for dialog methods with signal/timeout support */
	function createDialogPromise<T>(
		opts: ExtensionUIDialogOptions | undefined,
		defaultValue: T,
		request: Record<string, unknown>,
		parseResponse: (response: RpcExtensionUIResponse) => T,
	): Promise<T> {
		if (opts?.signal?.aborted) return Promise.resolve(defaultValue);

		const id = crypto.randomUUID();
		return new Promise((resolve, reject) => {
			let timeoutId: ReturnType<typeof setTimeout> | undefined;

			const cleanup = () => {
				if (timeoutId) clearTimeout(timeoutId);
				opts?.signal?.removeEventListener("abort", onAbort);
				pendingExtensionRequests.delete(id);
			};

			const onAbort = () => {
				cleanup();
				resolve(defaultValue);
			};
			opts?.signal?.addEventListener("abort", onAbort, { once: true });

			if (opts?.timeout) {
				timeoutId = setTimeout(() => {
					cleanup();
					resolve(defaultValue);
				}, opts.timeout);
			}

			pendingExtensionRequests.set(id, {
				resolve: (response: RpcExtensionUIResponse) => {
					cleanup();
					resolve(parseResponse(response));
				},
				reject,
			});
			output({ type: "extension_ui_request", id, ...request } as RpcExtensionUIRequest);
		});
	}

	/**
	 * Create an extension UI context that uses the RPC protocol.
	 */
	const createExtensionUIContext = (): ExtensionUIContext => ({
		select: (title, options, opts) =>
			createDialogPromise(opts, undefined, { method: "select", title, options, timeout: opts?.timeout }, (r) =>
				"cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined,
			),

		confirm: (title, message, opts) =>
			createDialogPromise(opts, false, { method: "confirm", title, message, timeout: opts?.timeout }, (r) =>
				"cancelled" in r && r.cancelled ? false : "confirmed" in r ? r.confirmed : false,
			),

		input: (title, placeholder, opts) =>
			createDialogPromise(opts, undefined, { method: "input", title, placeholder, timeout: opts?.timeout }, (r) =>
				"cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined,
			),

		notify(message: string, type?: "info" | "warning" | "error"): void {
			// Fire and forget - no response needed
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "notify",
				message,
				notifyType: type,
			} as RpcExtensionUIRequest);
		},

		onTerminalInput(): () => void {
			// Raw terminal input not supported in RPC mode
			return () => {};
		},

		setStatus(key: string, text: string | undefined): void {
			// Fire and forget - no response needed
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "setStatus",
				statusKey: key,
				statusText: text,
			} as RpcExtensionUIRequest);
		},

		setWorkingMessage(_message?: string): void {
			// Working message not supported in RPC mode - requires TUI loader access
		},

		setWorkingVisible(_visible: boolean): void {
			// Working visibility not supported in RPC mode - requires TUI loader access
		},

		setWorkingIndicator(_options?: WorkingIndicatorOptions): void {
			// Working indicator customization not supported in RPC mode - requires TUI loader access
		},

		setHiddenThinkingLabel(_label?: string): void {
			// Hidden thinking label not supported in RPC mode - requires TUI message rendering access
		},

		setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions): void {
			// Only support string arrays in RPC mode - factory functions are ignored
			if (content === undefined || Array.isArray(content)) {
				output({
					type: "extension_ui_request",
					id: crypto.randomUUID(),
					method: "setWidget",
					widgetKey: key,
					widgetLines: content as string[] | undefined,
					widgetPlacement: options?.placement,
				} as RpcExtensionUIRequest);
			}
			// Component factories are not supported in RPC mode - would need TUI access
		},

		setFooter(_factory: unknown): void {
			// Custom footer not supported in RPC mode - requires TUI access
		},

		setHeader(_factory: unknown): void {
			// Custom header not supported in RPC mode - requires TUI access
		},

		setTitle(title: string): void {
			// Fire and forget - host can implement terminal title control
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "setTitle",
				title,
			} as RpcExtensionUIRequest);
		},

		async custom() {
			// Custom UI not supported in RPC mode
			return undefined as never;
		},

		pasteToEditor(text: string): void {
			// Paste handling not supported in RPC mode - falls back to setEditorText
			this.setEditorText(text);
		},

		setEditorText(text: string): void {
			// Fire and forget - host can implement editor control
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "set_editor_text",
				text,
			} as RpcExtensionUIRequest);
		},

		getEditorText(): string {
			// Synchronous method can't wait for RPC response
			// Host should track editor state locally if needed
			return "";
		},

		async editor(title: string, prefill?: string): Promise<string | undefined> {
			const id = crypto.randomUUID();
			return new Promise((resolve, reject) => {
				pendingExtensionRequests.set(id, {
					resolve: (response: RpcExtensionUIResponse) => {
						if ("cancelled" in response && response.cancelled) {
							resolve(undefined);
						} else if ("value" in response) {
							resolve(response.value);
						} else {
							resolve(undefined);
						}
					},
					reject,
				});
				output({ type: "extension_ui_request", id, method: "editor", title, prefill } as RpcExtensionUIRequest);
			});
		},

		addAutocompleteProvider(): void {
			// Autocomplete provider composition is not supported in RPC mode
		},

		setEditorComponent(): void {
			// Custom editor components not supported in RPC mode
		},

		getEditorComponent() {
			// Custom editor components not supported in RPC mode
			return undefined;
		},

		get theme() {
			return theme;
		},

		getAllThemes() {
			return [];
		},

		getTheme(_name: string) {
			return undefined;
		},

		setTheme(_theme: string | Theme) {
			// Theme switching not supported in RPC mode
			return { success: false, error: "Theme switching not supported in RPC mode" };
		},

		getToolsExpanded() {
			// Tool expansion not supported in RPC mode - no TUI
			return false;
		},

		setToolsExpanded(_expanded: boolean) {
			// Tool expansion not supported in RPC mode - no TUI
		},
	});

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
		// stderr, never stdout: stdout carries the RPC protocol.
		writeDiagnosticsToStderr(runtimeHost.takeUnreportedDiagnostics());
	});

	const rebindSession = async (): Promise<void> => {
		session = runtimeHost.session;
		// Subscribe before binding so events emitted by session_start handlers (e.g. appended entries) reach the client.
		unsubscribe?.();
		unsubscribeBackpressure?.();
		unsubscribe = session.subscribe((event) => {
			output(toJsonEvent(event));
			if (event.type === "agent_settled") {
				checkShutdownRequested();
			}
		});
		unsubscribeBackpressure = session.agent.subscribe(async () => {
			await waitForRawStdoutBackpressure();
		});
		await session.bindExtensions({
			uiContext: createExtensionUIContext(),
			mode: "rpc",
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (options) => runtimeHost.newSession(options),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, options) => {
					const result = await session.navigateTree(targetId, {
						summarize: options?.summarize,
						customInstructions: options?.customInstructions,
						replaceInstructions: options?.replaceInstructions,
						label: options?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, options) => {
					return runtimeHost.switchSession(sessionPath, options);
				},
				reload: async () => {
					await session.reload();
				},
			},
			shutdownHandler: () => {
				shutdownRequested = true;
				// An idle session has no command response or agent_settled left to check the flag.
				// Check on the next tick so the requesting handler finishes first.
				setImmediate(checkShutdownRequested);
			},
			onError: (err) => {
				output({ type: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error });
			},
		});
	};

	const registerSignalHandlers = (): void => {
		const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];

		for (const signal of signals) {
			const exitCode = signal === "SIGHUP" ? 129 : 143;
			// Handlers stay registered until exit: without one, a signal during shutdown would kill
			// the process before dispose() finishes (for example a pending MCP token refresh).
			process.on(signal, () => {
				signalCount++;
				killTrackedDetachedChildren();
				if (!shuttingDown) {
					void shutdown(exitCode, signal);
				} else if (signalCount > 1) {
					// Process managers often close stdin and send SIGTERM together, so one signal
					// during shutdown is not a request to skip cleanup; a repeated one is.
					process.exit(exitCode);
				}
			});
		}
	};

	await rebindSession();
	registerSignalHandlers();

	// Handle a single command
	const handleCommand = async (command: RpcCommand): Promise<RpcResponse | undefined> => {
		const id = command.id;

		switch (command.type) {
			// =================================================================
			// Prompting
			// =================================================================

			case "prompt": {
				// Start prompt handling immediately, but emit the authoritative response only after
				// prompt preflight succeeds. Queued and immediately handled prompts also count as success.
				let preflightSucceeded = false;
				// Extension commands run inside prompt(); defer shutdown requests until it settles.
				activeCommands++;
				void session
					.prompt(command.message, {
						images: command.images,
						streamingBehavior: command.streamingBehavior,
						source: "rpc",
						preflightResult: (disposition) => {
							preflightSucceeded = true;
							output(success(id, "prompt", { disposition }));
						},
					})
					.catch((e) => {
						if (!preflightSucceeded) {
							output(error(id, "prompt", e.message));
						}
					})
					.finally(() => {
						activeCommands--;
						checkShutdownRequested();
					});
				return undefined;
			}

			case "steer": {
				const disposition = await session.steer(command.message, command.images, { source: "rpc" });
				return success(id, "steer", { disposition });
			}

			case "follow_up": {
				const disposition = await session.followUp(command.message, command.images, { source: "rpc" });
				return success(id, "follow_up", { disposition });
			}

			case "abort": {
				await session.abort();
				return success(id, "abort");
			}

			case "clear_queue": {
				return success(id, "clear_queue", session.clearQueue());
			}

			case "new_session": {
				const options = command.parentSession ? { parentSession: command.parentSession } : undefined;
				const result = await runtimeHost.newSession(options);
				return success(id, "new_session", result);
			}

			// =================================================================
			// State
			// =================================================================

			case "get_state": {
				const state: RpcSessionState = {
					model: session.model,
					thinkingLevel: session.thinkingLevel,
					isStreaming: session.isStreaming,
					isCompacting: session.isCompacting,
					steeringMode: session.steeringMode,
					followUpMode: session.followUpMode,
					sessionFile: session.sessionFile,
					sessionId: session.sessionId,
					sessionName: session.sessionName,
					autoCompactionEnabled: session.autoCompactionEnabled,
					messageCount: session.messages.length,
					pendingMessageCount: session.pendingMessageCount,
				};
				return success(id, "get_state", state);
			}

			// =================================================================
			// Model
			// =================================================================

			case "set_model": {
				const models = session.modelRuntime.getAvailableSnapshot();
				const model = models.find((m) => m.provider === command.provider && m.id === command.modelId);
				if (!model) {
					return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				await session.setModel(model);
				return success(id, "set_model", model);
			}

			case "cycle_model": {
				const result = await session.cycleModel();
				if (!result) {
					return success(id, "cycle_model", null);
				}
				return success(id, "cycle_model", result);
			}

			case "get_available_models": {
				const models = session.modelRuntime.getAvailableSnapshot();
				return success(id, "get_available_models", { models });
			}

			// =================================================================
			// Thinking
			// =================================================================

			case "set_thinking_level": {
				session.setThinkingLevel(command.level);
				return success(id, "set_thinking_level");
			}

			case "cycle_thinking_level": {
				const level = session.cycleThinkingLevel();
				if (!level) {
					return success(id, "cycle_thinking_level", null);
				}
				return success(id, "cycle_thinking_level", { level });
			}

			case "get_available_thinking_levels": {
				const levels = session.getAvailableThinkingLevels();
				return success(id, "get_available_thinking_levels", { levels });
			}

			// =================================================================
			// Queue Modes
			// =================================================================

			case "set_steering_mode": {
				session.setSteeringMode(command.mode);
				return success(id, "set_steering_mode");
			}

			case "set_follow_up_mode": {
				session.setFollowUpMode(command.mode);
				return success(id, "set_follow_up_mode");
			}

			// =================================================================
			// Compaction
			// =================================================================

			case "compact": {
				const result = await session.compact(command.customInstructions);
				return success(id, "compact", result);
			}

			case "set_auto_compaction": {
				session.setAutoCompactionEnabled(command.enabled);
				return success(id, "set_auto_compaction");
			}

			// =================================================================
			// Retry
			// =================================================================

			case "set_auto_retry": {
				session.setAutoRetryEnabled(command.enabled);
				return success(id, "set_auto_retry");
			}

			case "abort_retry": {
				session.abortRetry();
				return success(id, "abort_retry");
			}

			// =================================================================
			// Bash
			// =================================================================

			case "bash": {
				const eventResult = await session.extensionRunner.emitUserBash({
					type: "user_bash",
					command: command.command,
					excludeFromContext: command.excludeFromContext ?? false,
					cwd: session.sessionManager.getCwd(),
				});

				if (eventResult?.result) {
					session.recordBashResult(command.command, eventResult.result, {
						excludeFromContext: command.excludeFromContext,
					});
					return success(id, "bash", eventResult.result);
				}

				const result = await session.executeBash(command.command, undefined, {
					excludeFromContext: command.excludeFromContext,
					id,
					operations: eventResult?.operations,
				});
				return success(id, "bash", result);
			}

			case "abort_bash": {
				session.abortBash();
				return success(id, "abort_bash");
			}

			// =================================================================
			// Session
			// =================================================================

			case "get_session_stats": {
				const stats = session.getSessionStats();
				return success(id, "get_session_stats", stats);
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath);
				return success(id, "export_html", { path });
			}

			case "switch_session": {
				const result = await runtimeHost.switchSession(command.sessionPath);
				return success(id, "switch_session", result);
			}

			case "fork": {
				const result = await runtimeHost.fork(command.entryId);
				return success(id, "fork", { text: result.selectedText, cancelled: result.cancelled });
			}

			case "clone": {
				const leafId = session.sessionManager.getLeafId();
				if (!leafId) {
					return error(id, "clone", "Cannot clone session: no current entry selected");
				}
				const result = await runtimeHost.fork(leafId, { position: "at" });
				return success(id, "clone", { cancelled: result.cancelled });
			}

			case "get_fork_messages": {
				const messages = session.getUserMessagesForForking();
				return success(id, "get_fork_messages", { messages });
			}

			case "get_entries": {
				const sessionManager = session.sessionManager;
				let entries = sessionManager.getEntries();
				if (command.since !== undefined) {
					const sinceIndex = entries.findIndex((e) => e.id === command.since);
					if (sinceIndex === -1) {
						return error(id, "get_entries", `Entry not found: ${command.since}`);
					}
					entries = entries.slice(sinceIndex + 1);
				}
				return success(id, "get_entries", { entries, leafId: sessionManager.getLeafId() });
			}

			case "get_tree": {
				const sessionManager = session.sessionManager;
				return success(id, "get_tree", { tree: sessionManager.getTree(), leafId: sessionManager.getLeafId() });
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return success(id, "get_last_assistant_text", { text });
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				session.setSessionName(name);
				return success(id, "set_session_name");
			}

			// =================================================================
			// Messages
			// =================================================================

			case "get_messages": {
				return success(id, "get_messages", { messages: session.messages });
			}

			// =================================================================
			// Commands (available for invocation via prompt)
			// =================================================================

			case "get_commands": {
				const commands: RpcSlashCommand[] = [];

				for (const command of session.extensionRunner.getRegisteredCommands()) {
					commands.push({
						name: command.invocationName,
						description: command.description,
						source: "extension",
						sourceInfo: command.sourceInfo,
					});
				}

				for (const template of session.promptTemplates) {
					commands.push({
						name: template.name,
						description: template.description,
						source: "prompt",
						sourceInfo: template.sourceInfo,
					});
				}

				for (const skill of session.resourceLoader.getSkills().skills) {
					commands.push({
						name: `skill:${skill.name}`,
						description: skill.description,
						source: "skill",
						sourceInfo: skill.sourceInfo,
					});
				}

				return success(id, "get_commands", { commands });
			}

			// =================================================================
			// Standard pi API: sessions
			// =================================================================

			case "list_sessions": {
				const result = await listSessions({
					cwd: command.cwd ?? session.sessionManager.getCwd(),
					sessionDir: command.sessionDir,
					scope: command.scope,
					limit: command.limit,
					offset: command.offset,
				});
				return success(id, "list_sessions", result);
			}

			case "rename_session": {
				const result = renameSession(command.sessionPath, command.name);
				return success(id, "rename_session", result);
			}

			case "delete_session": {
				deleteSessionFile(command.sessionPath, { activeSessionFile: session.sessionFile });
				return success(id, "delete_session", { deleted: true, sessionPath: command.sessionPath });
			}

			// =================================================================
			// Standard pi API: settings
			// =================================================================

			case "get_settings": {
				const snapshot = getSettingsSnapshot({
					cwd: session.sessionManager.getCwd(),
					agentDir: runtimeHost.services.agentDir,
					settingsManager: runtimeHost.services.settingsManager,
				});
				return success(id, "get_settings", snapshot);
			}

			case "update_settings": {
				const result = await updateSettings(
					{ scope: command.scope, patch: command.patch },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "update_settings", result);
			}

			// =================================================================
			// Standard pi API: providers
			// =================================================================

			case "get_providers": {
				const snapshot = await listProvidersSnapshot({
					cwd: session.sessionManager.getCwd(),
					agentDir: runtimeHost.services.agentDir,
					modelRuntime: session.modelRuntime,
					settingsManager: runtimeHost.services.settingsManager,
				});
				return success(id, "get_providers", snapshot);
			}

			case "save_provider": {
				const result = await saveProviderConfig(
					{ provider: command.provider, scope: command.scope },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						modelRuntime: session.modelRuntime,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "save_provider", result);
			}

			case "delete_provider": {
				const result = await removeProviderConfig(command.providerId, {
					cwd: session.sessionManager.getCwd(),
					agentDir: runtimeHost.services.agentDir,
					modelRuntime: session.modelRuntime,
					settingsManager: runtimeHost.services.settingsManager,
				});
				return success(id, "delete_provider", result);
			}

			case "test_provider": {
				const result = await testProvider(
					{ providerId: command.providerId, modelId: command.modelId, prompt: command.prompt },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						modelRuntime: session.modelRuntime,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "test_provider", result);
			}

			case "set_default_model": {
				const result = await setDefaultModel(
					{ provider: command.provider, modelId: command.modelId },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "set_default_model", result);
			}

			case "set_provider_credential": {
				const result = await setProviderCredential(
					{ providerId: command.providerId, apiKey: command.apiKey },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						modelRuntime: session.modelRuntime,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "set_provider_credential", result);
			}

			// =================================================================
			// Standard pi API: tools
			// =================================================================

			case "get_tools": {
				const active = session.getActiveToolNames();
				const callable = new Set(session.getCallableToolNames());
				const activeSet = new Set(active);
				const tools = session.getAllTools().map((tool) => ({
					name: tool.name,
					description: tool.description,
					active: activeSet.has(tool.name),
					callable: callable.has(tool.name),
					source: tool.sourceInfo,
					exposure: tool.exposure,
					...(tool.annotations ? { annotations: tool.annotations } : {}),
				}));
				return success(id, "get_tools", { tools, active });
			}

			case "set_active_tools": {
				if (command.tools !== undefined && (command.add !== undefined || command.remove !== undefined)) {
					return error(id, "set_active_tools", "Use either tools or add/remove, not both");
				}
				const known = new Set(session.getAllTools().map((tool) => tool.name));
				const current = session.getActiveToolNames();
				let next: string[];
				if (command.tools !== undefined) {
					const unknown = command.tools.filter((name) => !known.has(name));
					if (unknown.length > 0) {
						return error(id, "set_active_tools", `Unknown tool(s): ${unknown.join(", ")}`);
					}
					next = [...new Set(command.tools)];
				} else {
					const add = command.add ?? [];
					const remove = command.remove ?? [];
					const unknown = [...add, ...remove].filter((name) => !known.has(name));
					if (unknown.length > 0) {
						return error(id, "set_active_tools", `Unknown tool(s): ${unknown.join(", ")}`);
					}
					const removeSet = new Set(remove);
					next = [...new Set([...current.filter((name) => !removeSet.has(name)), ...add])];
				}
				const before = new Set(current);
				const after = new Set(next);
				let persisted = false;
				if (command.persist) {
					const settingsManager = runtimeHost.services.settingsManager;
					const added = next.filter((name) => !before.has(name));
					const removed = current.filter((name) => !after.has(name));
					const changed = new Set([...added, ...removed]);
					const entries = (settingsManager.getGlobalSettings().defaultTools ?? []).filter(
						(entry) => !(isToolModifier(entry) && changed.has(entry.slice(1))),
					);
					entries.push(...added.map((name) => `+${name}`), ...removed.map((name) => `-${name}`));
					settingsManager.updateSettings({ defaultTools: entries }, "global");
					await settingsManager.flush();
					persisted = true;
				}
				session.setActiveToolsByName(next);
				return success(id, "set_active_tools", { active: session.getActiveToolNames(), persisted });
			}

			// =================================================================
			// Standard pi API: skills
			// =================================================================

			case "get_skills": {
				const result = listSkills({
					cwd: command.cwd ?? session.sessionManager.getCwd(),
					agentDir: runtimeHost.services.agentDir,
					resourceLoader: session.resourceLoader,
				});
				return success(id, "get_skills", result);
			}

			case "read_skill_file": {
				const result = readSkillFile(
					{ name: command.name, file: command.file },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						resourceLoader: session.resourceLoader,
					},
				);
				return success(id, "read_skill_file", result);
			}

			case "save_skill": {
				const result = saveSkill(
					{
						name: command.name,
						files: command.files,
						content: command.content,
						scope: command.scope,
					},
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						resourceLoader: session.resourceLoader,
					},
				);
				if (command.reload) await session.reload();
				return success(id, "save_skill", result);
			}

			case "delete_skill": {
				const result = deleteSkill(
					{ name: command.name, scope: command.scope },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						resourceLoader: session.resourceLoader,
					},
				);
				if (command.reload) await session.reload();
				return success(id, "delete_skill", result);
			}

			// =================================================================
			// Standard pi API: extensions, packages
			// =================================================================

			case "get_extensions": {
				const result = listExtensionsSnapshot({
					cwd: command.cwd ?? session.sessionManager.getCwd(),
					agentDir: runtimeHost.services.agentDir,
					resourceLoader: session.resourceLoader,
					settingsManager: runtimeHost.services.settingsManager,
				});
				return success(id, "get_extensions", result);
			}

			case "set_extension_enabled": {
				const result = await setExtensionEnabled(
					{
						name: command.name,
						path: command.path,
						enabled: command.enabled,
						scope: command.scope,
					},
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						resourceLoader: session.resourceLoader,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "set_extension_enabled", result);
			}

			case "reload_resources": {
				await session.reload();
				const loader = session.resourceLoader;
				const extensions = loader.getExtensions();
				const diagnostics: Array<{ type: string; message: string; path?: string }> = [];
				for (const item of extensions.errors) {
					diagnostics.push({ type: "error", message: item.error, path: item.path });
				}
				for (const item of extensions.warnings ?? []) {
					diagnostics.push({ type: "warning", message: item.warning, path: item.path });
				}
				for (const item of loader.getSkills().diagnostics) {
					diagnostics.push({
						type: item.type,
						message: item.message,
						...(item.path ? { path: item.path } : {}),
					});
				}
				return success(id, "reload_resources", { reloaded: true, diagnostics });
			}

			case "install_package": {
				const result = await installPackage(
					{ source: command.source, scope: command.scope },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						resourceLoader: session.resourceLoader,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				await session.reload();
				return success(id, "install_package", result);
			}

			case "remove_package": {
				const result = await removePackage(
					{ source: command.source, scope: command.scope },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						resourceLoader: session.resourceLoader,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				await session.reload();
				return success(id, "remove_package", result);
			}

			case "update_packages": {
				const result = await updatePackages(
					{ source: command.source },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						resourceLoader: session.resourceLoader,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				await session.reload();
				return success(id, "update_packages", result);
			}

			case "check_package_updates": {
				const result = await checkPackageUpdates({
					cwd: session.sessionManager.getCwd(),
					agentDir: runtimeHost.services.agentDir,
					resourceLoader: session.resourceLoader,
					settingsManager: runtimeHost.services.settingsManager,
				});
				return success(id, "check_package_updates", result);
			}

			// =================================================================
			// Standard pi API: MCP servers
			// =================================================================

			case "get_mcp_servers": {
				const result = readMcpConfig({
					cwd: command.cwd ?? session.sessionManager.getCwd(),
					agentDir: runtimeHost.services.agentDir,
					settingsManager: runtimeHost.services.settingsManager,
				});
				return success(id, "get_mcp_servers", result);
			}

			case "save_mcp_server": {
				const result = writeMcpServer(
					{ name: command.name, config: command.config, scope: command.scope },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "save_mcp_server", result);
			}

			case "delete_mcp_server": {
				const result = removeMcpServer(
					{ name: command.name, scope: command.scope },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "delete_mcp_server", result);
			}

			case "set_mcp_server_enabled": {
				const result = setMcpServerEnabled(
					{ name: command.name, enabled: command.enabled, scope: command.scope },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "set_mcp_server_enabled", result);
			}

			case "test_mcp_server": {
				const result = await testMcpServer(
					{ name: command.name, config: command.config },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "test_mcp_server", result);
			}

			// =================================================================
			// Standard pi API: prompt layers
			// =================================================================

			case "get_prompt_config": {
				const result = readPromptConfig({
					cwd: command.cwd ?? session.sessionManager.getCwd(),
					agentDir: runtimeHost.services.agentDir,
					settingsManager: runtimeHost.services.settingsManager,
					resourceLoader: session.resourceLoader,
				});
				return success(id, "get_prompt_config", result);
			}

			case "set_prompt_config": {
				const result = writePromptConfig(
					{
						scope: command.scope,
						systemPrompt: command.systemPrompt,
						appendSystemPrompt: command.appendSystemPrompt,
					},
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				await session.reload();
				return success(id, "set_prompt_config", result);
			}

			// =================================================================
			// Standard pi API: agent profiles (settings.json -> profiles)
			// =================================================================

			case "get_profiles": {
				const result = getProfiles({
					cwd: session.sessionManager.getCwd(),
					agentDir: runtimeHost.services.agentDir,
					settingsManager: runtimeHost.services.settingsManager,
				});
				return success(id, "get_profiles", result);
			}

			case "set_profile": {
				const result = await setProfile(
					{ name: command.name, profile: command.profile, scope: command.scope },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "set_profile", result);
			}

			case "delete_profile": {
				const result = await deleteProfile(
					{ name: command.name, scope: command.scope },
					{
						cwd: session.sessionManager.getCwd(),
						agentDir: runtimeHost.services.agentDir,
						settingsManager: runtimeHost.services.settingsManager,
					},
				);
				return success(id, "delete_profile", result);
			}

			// =================================================================
			// Standard pi API: version, stats, diagnostics, logs, backups
			// =================================================================

			case "get_version": {
				return success(id, "get_version", getVersionInfo());
			}

			case "get_stats": {
				const result = await aggregateSessionStats({
					cwd: command.cwd ?? session.sessionManager.getCwd(),
					scope: command.scope,
					since: command.since,
				});
				return success(id, "get_stats", result);
			}

			case "get_diagnostics": {
				const runtime = runtimeHost.takeUnreportedDiagnostics().map((item) => ({
					type: item.type,
					message: item.message,
				}));
				const loader = session.resourceLoader;
				const extensions = loader.getExtensions();
				const settingsErrors = runtimeHost.services.settingsManager.drainErrors().map((item) => ({
					scope: item.scope,
					message: item.error.message,
					...(item.path ? { path: item.path } : {}),
				}));
				const diagnostics = {
					runtime,
					extensions: {
						errors: extensions.errors,
						warnings: extensions.warnings ?? [],
					},
					resources: {
						skills: loader.getSkills().diagnostics.map((item) => ({
							type: item.type,
							message: item.message,
							...(item.path ? { path: item.path } : {}),
						})),
					},
					session: {
						...(runtimeHost.modelFallbackMessage
							? { modelFallbackMessage: runtimeHost.modelFallbackMessage }
							: {}),
					},
					settings: { errors: settingsErrors },
				};
				return success(id, "get_diagnostics", diagnostics);
			}

			case "get_logs": {
				const result = readLogs(
					{ source: command.source, lines: command.lines, since: command.since },
					{ agentDir: runtimeHost.services.agentDir },
				);
				return success(id, "get_logs", result);
			}

			case "get_cron_jobs": {
				const result = listCronJobs({
					type: command.kind,
					agentDir: runtimeHost.services.agentDir,
				});
				return success(id, "get_cron_jobs", result);
			}

			case "save_cron_job": {
				const result = await saveCronJob({ job: command.job }, { agentDir: runtimeHost.services.agentDir });
				return success(id, "save_cron_job", result);
			}

			case "delete_cron_job": {
				const result = await deleteCronJob({ id: command.jobId }, { agentDir: runtimeHost.services.agentDir });
				return success(id, "delete_cron_job", result);
			}

			case "run_cron_job": {
				const result = await runCronJob({ id: command.jobId }, { agentDir: runtimeHost.services.agentDir });
				return success(id, "run_cron_job", result);
			}

			case "list_backups": {
				const result = listBackups({ agentDir: runtimeHost.services.agentDir });
				return success(id, "list_backups", result);
			}

			case "create_backup": {
				const result = createBackup(
					{ includes: command.includes, note: command.note },
					{ agentDir: runtimeHost.services.agentDir },
				);
				return success(id, "create_backup", result);
			}

			case "restore_backup": {
				const result = restoreBackup({ name: command.name }, { agentDir: runtimeHost.services.agentDir });
				return success(id, "restore_backup", result);
			}

			case "delete_backup": {
				const result = deleteBackup({ name: command.name }, { agentDir: runtimeHost.services.agentDir });
				return success(id, "delete_backup", result);
			}

			default: {
				const unknownCommand = command as { type: string };
				return error(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};

	let detachInput = () => {};

	/** Dispose the runtime and exit. Runs once; later calls (stdin EOF after a signal) do nothing. */
	async function shutdown(exitCode = 0, signal?: NodeJS.Signals): Promise<void> {
		if (shuttingDown) return;
		shuttingDown = true;
		unsubscribe?.();
		unsubscribeBackpressure?.();
		await runtimeHost.dispose();
		detachInput();
		process.stdin.pause();
		if (signal !== "SIGTERM") {
			await flushRawStdout();
		}
		// dispose() only starts killing a running `bash` command, which on Windows loses the race with
		// exit. After the last await, so it also catches a shell spawned after the abort.
		killTrackedDetachedChildren();
		process.exit(exitCode);
	}

	/**
	 * Shut down if an extension requested it and nothing still needs the process: input is attached,
	 * no command (including a prompt that has not settled) is being handled, and the session is idle.
	 * Each of those ending calls this again.
	 */
	function checkShutdownRequested(): void {
		if (!shutdownRequested || shuttingDown || !inputReady || activeCommands > 0 || !session.isIdle) return;
		void shutdown();
	}

	const handleInputLine = async (line: string) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (parseError: unknown) {
			output(
				error(
					undefined,
					"parse",
					`Failed to parse command: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
				),
			);
			await waitForRawStdoutBackpressure();
			return;
		}

		// Handle extension UI responses
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"type" in parsed &&
			parsed.type === "extension_ui_response"
		) {
			const response = parsed as RpcExtensionUIResponse;
			const pending = pendingExtensionRequests.get(response.id);
			if (pending) {
				pendingExtensionRequests.delete(response.id);
				pending.resolve(response);
			}
			return;
		}

		const command = parsed as RpcCommand;
		activeCommands++;
		try {
			let response: RpcResponse | undefined;
			try {
				response = await handleCommand(command);
			} finally {
				activeCommands--;
			}
			if (response) {
				output(response);
				await waitForRawStdoutBackpressure();
			}
			checkShutdownRequested();
		} catch (commandError: unknown) {
			output(
				error(
					command.id,
					command.type,
					commandError instanceof Error ? commandError.message : String(commandError),
				),
			);
			await waitForRawStdoutBackpressure();
		}
	};

	const onInputEnd = () => {
		void shutdown();
	};
	process.stdin.on("end", onInputEnd);

	detachInput = (() => {
		const detachJsonl = attachJsonlLineReader(process.stdin, (line) => {
			void handleInputLine(line);
		});
		return () => {
			detachJsonl();
			process.stdin.off("end", onInputEnd);
		};
	})();
	inputReady = true;
	// Handle a shutdown requested during startup (e.g. from session_start).
	checkShutdownRequested();

	// Keep process alive forever
	return new Promise(() => {});
}
