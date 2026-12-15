/**
 * Standard pi API: provider configuration.
 *
 * Reads providers and models from ModelRuntime, writes models.json atomically
 * (validated with the real ModelsConfig schema before replacing the file), and
 * never returns credentials or header values.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "../../config.ts";
import { ModelConfig } from "../model-config.ts";
import { ModelRuntime } from "../model-runtime.ts";
import { SettingsManager } from "../settings-manager.ts";
import { atomicWriteFile, isRecord, readJsonDocument, serializeJsonDocument, withFileLockAsync } from "./common.ts";

export interface ProvidersApiOptions {
	cwd?: string;
	agentDir?: string;
	modelRuntime?: ModelRuntime;
	settingsManager?: SettingsManager;
}

export interface ProviderModelSummary {
	id: string;
	name?: string;
	api?: string;
	reasoning?: boolean;
	input?: unknown;
	contextWindow?: number;
	maxTokens?: number;
	thinkingLevelMap?: unknown;
	cost?: unknown;
}

export interface ProviderSummary {
	id: string;
	name?: string;
	api?: string;
	baseUrl?: string;
	hasAuth: boolean;
	authType?: "api_key" | "oauth";
	builtin: boolean;
	source: "builtin" | "models.json";
	models: ProviderModelSummary[];
}

export interface ProvidersSnapshot {
	providers: ProviderSummary[];
	defaults: { provider?: string; model?: string; thinkingLevel?: string };
}

export interface ProviderInput {
	id: string;
	[key: string]: unknown;
}

interface ProviderContext {
	cwd: string;
	agentDir: string;
	modelsPath: string;
	modelRuntime: ModelRuntime;
	settingsManager: SettingsManager;
}

async function resolveProviderContext(options: ProvidersApiOptions): Promise<ProviderContext> {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const modelRuntime =
		options.modelRuntime ??
		(await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		}));
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	return { cwd, agentDir, modelsPath: join(agentDir, "models.json"), modelRuntime, settingsManager };
}

function summarizeModel(model: {
	id: string;
	name?: string;
	api?: string;
	reasoning?: boolean;
	input?: unknown;
	contextWindow?: number;
	maxTokens?: number;
	thinkingLevelMap?: unknown;
	cost?: unknown;
}): ProviderModelSummary {
	return {
		id: model.id,
		...(model.name !== undefined ? { name: model.name } : {}),
		...(model.api !== undefined ? { api: model.api } : {}),
		...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
		...(model.input !== undefined ? { input: model.input } : {}),
		...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
		...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
		...(model.thinkingLevelMap !== undefined ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
		...(model.cost !== undefined ? { cost: model.cost } : {}),
	};
}

function readModelsProviderMap(modelsPath: string): Map<string, Record<string, unknown>> {
	const map = new Map<string, Record<string, unknown>>();
	try {
		const { document } = readJsonDocument(modelsPath);
		if (isRecord(document.providers)) {
			for (const [id, config] of Object.entries(document.providers)) {
				if (isRecord(config)) map.set(id, config);
			}
		}
	} catch {
		// A malformed models.json is reported by ModelRuntime.getError().
	}
	return map;
}

function summarizeProvider(
	modelRuntime: ModelRuntime,
	providerId: string,
	modelsProviders: Map<string, Record<string, unknown>> = new Map(),
): ProviderSummary {
	const provider = modelRuntime.getProvider(providerId);
	const registered = modelsProviders.get(providerId);
	const hasAuth = modelRuntime.hasConfiguredAuth(providerId);
	const isOAuth = modelRuntime.isUsingOAuth(providerId);
	return {
		id: providerId,
		...(provider?.name ? { name: provider.name } : {}),
		...(registered && typeof registered.api === "string" ? { api: registered.api } : {}),
		...((provider?.baseUrl ?? registered?.baseUrl)
			? { baseUrl: String(provider?.baseUrl ?? registered?.baseUrl) }
			: {}),
		hasAuth,
		...(hasAuth ? { authType: isOAuth ? "oauth" : "api_key" } : {}),
		builtin: registered === undefined,
		source: registered === undefined ? "builtin" : "models.json",
		models: modelRuntime.getModels(providerId).map((model) => summarizeModel(model as never)),
	};
}

export async function listProvidersSnapshot(options: ProvidersApiOptions = {}): Promise<ProvidersSnapshot> {
	const { modelsPath, modelRuntime, settingsManager } = await resolveProviderContext(options);
	const modelsProviders = readModelsProviderMap(modelsPath);
	const providerIds = modelRuntime.getProviders().map((provider) => provider.id);
	const providers = providerIds.map((id) => summarizeProvider(modelRuntime, id, modelsProviders));
	const defaults: ProvidersSnapshot["defaults"] = {};
	const provider = settingsManager.getDefaultProvider();
	const model = settingsManager.getDefaultModel();
	const thinkingLevel = settingsManager.getDefaultThinkingLevel();
	if (provider !== undefined) defaults.provider = provider;
	if (model !== undefined) defaults.model = model;
	if (thinkingLevel !== undefined) defaults.thinkingLevel = thinkingLevel;
	return { providers, defaults };
}

async function validateModelsDocument(document: Record<string, unknown>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pi-models-"));
	const file = join(dir, "models.json");
	try {
		writeFileSync(file, JSON.stringify(document, null, 2), "utf-8");
		const config = await ModelConfig.load(file);
		const error = config.getError();
		if (error) throw new Error(error);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export interface SaveProviderInput {
	provider: ProviderInput;
	scope?: "user";
}

export interface SaveProviderResult {
	provider: ProviderSummary;
}

export async function saveProviderConfig(
	input: SaveProviderInput,
	options: ProvidersApiOptions = {},
): Promise<SaveProviderResult> {
	if (!isRecord(input.provider)) throw new Error("save_provider requires a provider object");
	const { id, ...rest } = input.provider;
	const providerId = typeof id === "string" ? id.trim() : "";
	if (!providerId) throw new Error("Provider id is required");
	const { modelsPath, modelRuntime } = await resolveProviderContext(options);
	const patch: Record<string, unknown> = { ...rest };
	if (patch.apiKey === null || patch.apiKey === "") delete patch.apiKey;

	await withFileLockAsync(modelsPath, async () => {
		const { document, indent } = readJsonDocument(modelsPath);
		const providers = isRecord(document.providers) ? document.providers : {};
		const existing = isRecord(providers[providerId]) ? (providers[providerId] as Record<string, unknown>) : {};
		const merged: Record<string, unknown> = { ...existing };
		for (const [key, value] of Object.entries(patch)) {
			if (value === undefined) continue;
			if (value === null) {
				delete merged[key];
				continue;
			}
			merged[key] = value;
		}
		providers[providerId] = merged;
		const next = { ...document, providers };
		await validateModelsDocument(next);
		atomicWriteFile(modelsPath, serializeJsonDocument(next, indent));
	});

	await modelRuntime.refresh({ allowNetwork: false });
	return { provider: summarizeProvider(modelRuntime, providerId, readModelsProviderMap(modelsPath)) };
}

export interface RemoveProviderResult {
	deleted: true;
	providerId: string;
}

export async function removeProviderConfig(
	providerId: string,
	options: ProvidersApiOptions = {},
): Promise<RemoveProviderResult> {
	const id = providerId.trim();
	if (!id) throw new Error("Provider id is required");
	const { modelsPath, modelRuntime } = await resolveProviderContext(options);

	let removedFromFile = false;
	await withFileLockAsync(modelsPath, async () => {
		const { document, indent } = readJsonDocument(modelsPath);
		const providers = isRecord(document.providers) ? document.providers : {};
		if (providers[id] === undefined) return;
		delete providers[id];
		const next = { ...document, providers };
		atomicWriteFile(modelsPath, serializeJsonDocument(next, indent));
		removedFromFile = true;
	});

	if (!removedFromFile) {
		if (modelRuntime.getProvider(id)) {
			throw new Error(`Cannot delete built-in provider "${id}"; override its configuration instead`);
		}
		throw new Error(`Provider not found: ${id}`);
	}

	// Drop credentials stored for the removed provider so no orphan secret remains.
	try {
		await modelRuntime.logout(id);
	} catch {
		// No stored credential, or the provider has no logout flow.
	}
	await modelRuntime.refresh({ allowNetwork: false });
	return { deleted: true, providerId: id };
}

export interface TestProviderInput {
	providerId: string;
	modelId?: string;
	prompt?: string;
}

export interface TestProviderResult {
	ok: boolean;
	providerId: string;
	modelId?: string;
	latencyMs?: number;
	error?: string;
	reply?: string;
}

export async function testProvider(
	input: TestProviderInput,
	options: ProvidersApiOptions = {},
): Promise<TestProviderResult> {
	const providerId = input.providerId.trim();
	if (!providerId) throw new Error("Provider id is required");
	const { modelRuntime } = await resolveProviderContext(options);
	const model = input.modelId
		? modelRuntime.getModel(providerId, input.modelId)
		: modelRuntime.getModels(providerId)[0];
	if (!model) {
		throw new Error(`Model not found: ${providerId}/${input.modelId ?? "(default)"}`);
	}
	const auth = await modelRuntime.checkAuth(providerId);
	if (!auth) {
		return { ok: false, providerId, modelId: model.id, error: "Provider is not configured" };
	}
	const start = Date.now();
	try {
		const reply = await modelRuntime.completeSimple(
			model,
			{
				messages: [{ role: "user", content: input.prompt ?? "Reply with OK.", timestamp: Date.now() }],
			},
			{ maxTokens: 64 },
		);
		const latencyMs = Date.now() - start;
		if (reply.stopReason === "error") {
			return {
				ok: false,
				providerId,
				modelId: model.id,
				latencyMs,
				error: reply.errorMessage ?? "Provider returned an error",
			};
		}
		const text = reply.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("");
		return { ok: true, providerId, modelId: model.id, latencyMs, reply: text };
	} catch (error) {
		return {
			ok: false,
			providerId,
			modelId: model.id,
			latencyMs: Date.now() - start,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export interface SetProviderCredentialInput {
	providerId: string;
	apiKey?: string;
}

export interface SetProviderCredentialResult {
	providerId: string;
	hasAuth: boolean;
}

export async function setProviderCredential(
	input: SetProviderCredentialInput,
	options: ProvidersApiOptions = {},
): Promise<SetProviderCredentialResult> {
	const providerId = input.providerId.trim();
	if (!providerId) throw new Error("Provider id is required");
	const { modelRuntime } = await resolveProviderContext(options);
	if (typeof input.apiKey === "string" && input.apiKey.length > 0) {
		await modelRuntime.setRuntimeApiKey(providerId, input.apiKey);
	} else {
		await modelRuntime.removeRuntimeApiKey(providerId);
	}
	return { providerId, hasAuth: modelRuntime.hasConfiguredAuth(providerId) };
}

export interface SetDefaultModelInput {
	provider: string;
	modelId: string;
}

export async function setDefaultModel(
	input: SetDefaultModelInput,
	options: ProvidersApiOptions = {},
): Promise<{ provider: string; modelId: string }> {
	if (!input.provider || !input.modelId) throw new Error("provider and modelId are required");
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	settingsManager.setDefaultModelAndProvider(input.provider, input.modelId);
	await settingsManager.flush();
	return { provider: input.provider, modelId: input.modelId };
}
