import type { BlackholeConfig } from "./config.ts";
import { coverageById } from "./om.ts";
import type {
    CoverageTier,
    ObservationRelevance,
    PendingObservation,
    PendingReflection,
} from "./om.ts";

/** Fullness below which the pool is never worth a dropper call. */
export const DROP_SKIP_FULLNESS = 0.1;
export const DROP_MIN_RATIO = 0.1;
export const DROP_MAX_RATIO = 0.5;
/** Tokens of new data that re-arm the dropper without waiting for pool pressure. */
export const DROP_TOKEN_CADENCE = 100_000;

const RELEVANCE_RANK: Record<ObservationRelevance, number> = {
    low: 0,
    medium: 1,
    high: 2,
    critical: 3,
};
const COVERAGE_RANK: Record<CoverageTier, number> = { strong: 0, partial: 1, none: 2 };

export const DROPPER_SYSTEM = `You are the dropper for an assistant's compacted memory.

These observations are the only record of past interactions once the raw conversation leaves
context. Dropping the wrong one makes future work repeat, contradict, or misremember the user.

Default action is KEEP. When uncertain, keep the observation.

What to drop, in priority order:
- Paraphrase duplicates: two observations stating the same fact. Keep the newest or most detailed.
- Redundant observations whose durable meaning a current reflection already carries.
- Superseded observations that a later observation clearly replaces.
- Routine acknowledgements and progress notes with no decision, constraint, exact error, path, or
  user-specific fact.
- Older observations no longer bearing working context.

Age is a preference, never a reason: prefer older safe drops, but never drop something unique
because it is old.

Coverage tiers are evidence, not permission:
- none - no reflection cites this observation. Be cautious.
- partial - one reflection cites it. Compare the observation to that reflection first.
- strong - two or more cite it. Stronger evidence the meaning is preserved; still check uniqueness.

Relevance is resistance to dropping, not a lock:
- low - consider first; drop only when it carries no unique detail.
- medium - drop when redundant or clearly obsolete.
- high - drop only when superseded or captured with equal fidelity.
- critical - never drop a fresh or uniquely load-bearing one.

Preservation floor. Do not drop an observation that uniquely carries any of:
- user preferences, constraints, corrections, identity or role facts;
- concrete completions future runs must not redo;
- named identifiers, file paths, functions, packages, tickets, commit ids, or exact commands;
- exact error messages, diagnostics, or test names;
- architectural decisions and their rationale;
- specific dates, deadlines, versions, or prices.

The message states the pool size, its target, and "maximum drops allowed this run". That maximum is
a hard bound, not a goal: propose fewer ids, or none.

Reply with the ids to drop, comma-separated, on a single line, and nothing else. An empty line means
keep everything.`;

export interface DropperGateInput {
    poolTokens: number;
    observedThisTurn: boolean;
    reflectedThisTurn: boolean;
    tokensSinceDrop: number;
    signature: string;
    lastSignature?: string;
}

/** Order-independent identity of the pool, so an untouched pool is not re-evaluated. */
export function poolSignature(observations: readonly PendingObservation[]): string {
    return observations
        .map((o) => o.id)
        .sort()
        .join(",");
}

/**
 * Trigger rule: upstream fires at `max(dropperPressureThreshold, dropperPoolFullnessThreshold)` of
 * the pool and does not retry a pool it already evaluated and left alone.
 */
export function shouldRunDropper(config: BlackholeConfig, input: DropperGateInput): boolean {
    if (input.observedThisTurn || input.reflectedThisTurn) return false;

    const poolMax = config.observationsPoolMaxTokens ?? 40000;
    if (poolMax <= 0) return false;

    const skipFullness = config.dropperPoolFullnessThreshold ?? DROP_SKIP_FULLNESS;
    const fullness = input.poolTokens / poolMax;
    if (fullness < skipFullness) return false;

    const changed = input.signature !== input.lastSignature;
    const pressure = Math.max(config.dropperPressureThreshold ?? 0.7, skipFullness);
    if (pressure < 1 && fullness >= pressure) return changed;
    return input.tokensSinceDrop >= DROP_TOKEN_CADENCE && changed;
}

/** Hard bound on how many observations one run may propose, 10%–50% of the droppable pool. */
export function maxDropCountForPool(
    observations: readonly PendingObservation[],
    poolTokens: number,
    poolMaxTokens: number,
): number {
    const droppable = observations.filter((o) => o.relevance !== "critical").length;
    if (droppable === 0) return 0;

    const fullness = poolTokens > 0 && poolMaxTokens > 0 ? poolTokens / poolMaxTokens : 0;
    if (fullness < DROP_SKIP_FULLNESS) return 0;

    const span = 1 - DROP_SKIP_FULLNESS;
    if (span <= 0) return Math.max(1, Math.floor(droppable * DROP_MAX_RATIO));
    const ratio =
        DROP_MIN_RATIO +
        ((Math.min(1, fullness) - DROP_SKIP_FULLNESS) / span) * (DROP_MAX_RATIO - DROP_MIN_RATIO);
    return Math.max(1, Math.floor(droppable * ratio));
}

/** One prompt line per observation, oldest first, with the two drop signals. */
export function formatObservationLines(
    observations: readonly PendingObservation[],
    coverage: ReadonlyMap<string, CoverageTier>,
): string[] {
    return observations.map(
        (o) =>
            `[${o.id}] ${new Date(o.createdAt).toISOString()} [${o.relevance ?? "medium"}] [coverage: ${coverage.get(o.id) ?? "none"}] ${o.text}`,
    );
}

export function buildDropperPrompt(
    config: BlackholeConfig,
    observations: readonly PendingObservation[],
    reflections: readonly PendingReflection[],
    maxDrops: number,
    poolTokens: number,
): string {
    const coverage = coverageById(observations, reflections);
    const poolMax = config.observationsPoolMaxTokens ?? 40000;
    const target = config.observationsPoolTargetTokens ?? 20000;
    return `ACTIVE OBSERVATIONS (oldest first):\n${formatObservationLines(observations, coverage).join("\n")}\n\nPOOL: ${poolTokens} observed tokens of ${poolMax} allowed; target ${target}.\nMAXIMUM DROPS ALLOWED THIS RUN: ${maxDrops}`;
}

const TOKEN_SEPARATORS = /[\s,;[\]{}"'`()]+/;

/**
 * Ids the model proposed to drop, restricted to ids that exist in the pool. A hallucinated id is
 * ignored and garbage text means "keep everything" — this never throws.
 */
export function parseDropIds(text: string, knownIds: ReadonlySet<string>): string[] {
    const picked: string[] = [];
    const seen = new Set<string>();
    for (const raw of text.split(TOKEN_SEPARATORS)) {
        const id = raw.replace(/^[-*]+/, "").replace(/[.,]+$/, "");
        if (id.length === 0 || seen.has(id) || !knownIds.has(id)) continue;
        seen.add(id);
        picked.push(id);
    }
    return picked;
}

/**
 * Deterministic ranker: the model proposes, this decides. Coverage first (a preserved meaning is
 * the best evidence), then relevance, then age, then the model's own ordering, capped by `maxDrops`.
 */
export function selectDropCandidates(
    ids: readonly string[],
    observations: readonly PendingObservation[],
    maxDrops: number,
    coverage: ReadonlyMap<string, CoverageTier>,
): string[] {
    if (maxDrops <= 0) return [];

    const byId = new Map(observations.map((o) => [o.id, o]));
    const proposals: Array<{ id: string; observation: PendingObservation; order: number }> = [];
    const seen = new Set<string>();
    for (const [order, id] of ids.entries()) {
        const observation = byId.get(id);
        if (!observation || seen.has(id)) continue;
        seen.add(id);
        proposals.push({ id, observation, order });
    }

    proposals.sort((a, b) => {
        const coverageDelta =
            COVERAGE_RANK[coverage.get(a.id) ?? "none"] -
            COVERAGE_RANK[coverage.get(b.id) ?? "none"];
        if (coverageDelta !== 0) return coverageDelta;
        const relevanceDelta =
            RELEVANCE_RANK[a.observation.relevance ?? "medium"] -
            RELEVANCE_RANK[b.observation.relevance ?? "medium"];
        if (relevanceDelta !== 0) return relevanceDelta;
        if (a.observation.createdAt !== b.observation.createdAt) {
            return a.observation.createdAt - b.observation.createdAt;
        }
        return a.order - b.order;
    });

    return proposals.slice(0, maxDrops).map((proposal) => proposal.id);
}

/** Last-resort guard: a model that keeps answering "keep" cannot let the pool exceed its maximum. */
export function exceedsHardCeiling(poolTokens: number, config: BlackholeConfig): boolean {
    return poolTokens > (config.observationsPoolMaxTokens ?? 40000);
}
