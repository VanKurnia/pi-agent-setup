import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ensureExtConfigDir, extConfigPath } from "../shared/ext-config.ts";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

export interface ConfiguredModel {
    provider?: string;
    id?: string;
    thinking?: ModelThinkingLevel;
}

/**
 * A model entry is usable only when it names both a provider and an id; missing
 * either leaves the worker it configures off. The menu reports and the workers
 * resolve through this one rule, so what the menu shows is what runs.
 */
export function isModelTarget(
    model: ConfiguredModel | undefined,
): model is ConfiguredModel & { provider: string; id: string } {
    return Boolean(model?.provider && model.id);
}

export interface BlackholeConfig {
    showWorkerMessages?: boolean;
    /**
     * Whether blackhole supplies the summary of a compaction. pi decides *when* to
     * compact, from `compaction.enabled` / `compaction.reserveTokens` in settings.json.
     */
    compaction?: "auto" | "off";
    compactionEngine?: "blackhole" | "pi-default";
    memory?: boolean;
    observeAfterTokens?: number;
    reflectAfterTokens?: number;
    observationsPoolMaxTokens?: number;
    observationsPoolTargetTokens?: number;
    /** Token cap for the reflection pool (summaries + worker preambles). */
    reflectionsPoolMaxTokens?: number;
    dropperPressureThreshold?: number;
    observerChunkMaxTokens?: number;
    model?: ConfiguredModel;
    observerModel?: ConfiguredModel;
    reflectorModel?: ConfiguredModel;
    dropperModel?: ConfiguredModel;
    /** Fraction of the observation pool below which the dropper is never called. */
    dropperPoolFullnessThreshold?: number;
    recallResponseMaxChars?: number;
}

export const DEFAULT_CONFIG: BlackholeConfig = {
    showWorkerMessages: true,
    compaction: "auto",
    compactionEngine: "blackhole",
    memory: true,
    observeAfterTokens: 25000,
    reflectAfterTokens: 25000,
    observationsPoolMaxTokens: 40000,
    observationsPoolTargetTokens: 20000,
    reflectionsPoolMaxTokens: 8000,
    dropperPressureThreshold: 0.7,
    dropperPoolFullnessThreshold: 0.1,
    observerChunkMaxTokens: 60000,
    recallResponseMaxChars: 4000,
};

export function getBlackholeDataDir(): string {
    return join(getAgentDir(), "pi-blackhole");
}

export function getBlackholeConfigPath(): string {
    return extConfigPath("pi-blackhole-config.json");
}

export function loadBlackholeConfig(): BlackholeConfig {
    const configPath = getBlackholeConfigPath();
    if (!existsSync(configPath)) return { ...DEFAULT_CONFIG };
    try {
        const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<BlackholeConfig>;
        // "manual" predates the host-driven trigger: pi owns the compaction threshold
        // now, so the two coincided and only "off" still turns the VCC summary off.
        const compaction = raw.compaction === "off" ? "off" : "auto";
        return { ...DEFAULT_CONFIG, ...raw, compaction };
    } catch {
        return { ...DEFAULT_CONFIG };
    }
}

/**
 * Set one key in the on-disk config, leaving the rest of the file alone so
 * hand-written notes and keys this extension does not define survive. An
 * `undefined` value removes the key, restoring that setting's default.
 *
 * Returns false without writing when the existing file is unreadable, so a
 * corrupt config is never replaced by the caller's partial view.
 */
export function setBlackholeConfigValue(key: keyof BlackholeConfig, value: unknown): boolean {
    const configPath = getBlackholeConfigPath();
    let raw: Record<string, unknown> = {};
    if (existsSync(configPath)) {
        try {
            raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
        } catch {
            return false;
        }
    }
    try {
        if (value === undefined) delete raw[key];
        else raw[key] = value;
        ensureExtConfigDir();
        writeFileSync(configPath, JSON.stringify(raw, null, 2), "utf8");
        return true;
    } catch {
        return false;
    }
}
