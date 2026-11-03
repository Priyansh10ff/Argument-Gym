import { action } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { buildSystemPrompt, SALES_PERSONAS } from "./prompts";
import {
  completeText,
  stripThinking,
  sanitizeText,
  sanitizeMessages,
  oneOf,
  parseBlock,
  parseArgueOutput,
  parseVerdict,
  ChatMessage,
  VerdictResult,
} from "./llmClient";

const MODES = ["standard", "courtroom", "sales"] as const;
const STANCES = ["for", "against"] as const;
const DIFFICULTIES = ["casual", "rigorous", "brutal"] as const;

const debateArgs = {
  topic: v.string(),
  stance: v.string(),
  difficulty: v.string(),
  mode: v.string(),
  scenario: v.optional(v.string()),
  persona: v.optional(v.string()),
  model: v.optional(v.string()),
};

type DebateArgs = {
  topic: string; stance: string; difficulty: string; mode: string;
  scenario?: string; persona?: string; model?: string;
};

async function systemPromptFor(ctx: any, args: DebateArgs, claims: string[]) {
  const userId = await getAuthUserId(ctx);
  const weaknessProfile = userId
    ? await ctx.runQuery(internal.weaknessProfiles.getForUser, { userId })
    : null;
  const persona = args.persona && args.persona in SALES_PERSONAS ? args.persona : "skeptical_cfo";
  return buildSystemPrompt({
    mode: oneOf(args.mode, MODES, "standard"),
    persona,
    scenario: sanitizeText(args.scenario ?? "", 3000),
    weaknessProfile,
    topic: sanitizeText(args.topic, 200),
    stance: oneOf(args.stance, STANCES, "for"),
    difficulty: oneOf(args.difficulty, DIFFICULTIES, "rigorous"),
    claims: claims.map((c) => sanitizeText(c, 300)).slice(0, 5),
  });
}

function wrapLLMError(e: any): never {
  const msg = String(e?.message || e);
  if (/401|invalid.*key|api.?key/i.test(msg)) throw new Error("LLM API key missing or invalid. Check Convex environment variables.");
  if (/429/.test(msg)) throw new Error("The model is rate limited right now. Wait a moment and try again.");
  throw new Error(`AI request failed: ${msg.slice(0, 200)}`);
}

// ─── Extract Claims ───────────────────────────────────────────────────────────
export const extractClaims = action({
  args: { statement: v.string(), ...debateArgs },
  handler: async (ctx, args) => {
    const sys = await systemPromptFor(ctx, args, []);
    let raw = "";
    try {
      raw = await completeText(
        sys,
        [{
          role: "user",
          content: `ACTION: EXTRACT_CLAIMS\nTopic: ${sanitizeText(args.topic, 200)}\nStance: ${args.stance}\nStatement: ${sanitizeText(args.statement, 3000)}`,
        }],
        600,
        args.model
      );
    } catch (e) { wrapLLMError(e); }

    const data = parseBlock<any>(stripThinking(raw), "CLAIMS");
    const claims: string[] = Array.isArray(data?.claims)
      ? data.claims.filter((c: unknown) => typeof c === "string" && c.trim()).slice(0, 3).map((c: string) => c.slice(0, 300))
      : [];
    if (claims.length === 0) {
      throw new Error("The model did not return claims in the expected format. Try again or switch model.");
    }
    return { claims, summary: typeof data.summary === "string" ? data.summary.slice(0, 400) : "" };
  },
});

// ─── Argue (non-streaming fallback) ──────────────────────────────────────────
export const argue = action({
  args: {
    messages: v.array(v.object({ role: v.string(), content: v.string() })),
    claims: v.array(v.string()),
    ...debateArgs,
  },
  handler: async (ctx, args) => {
    const sys = await systemPromptFor(ctx, args, args.claims);
    const messages = sanitizeMessages(args.messages);
    let raw = "";
    try {
      raw = await completeText(sys, messages, 900, args.model);
    } catch (e) { wrapLLMError(e); }
    const out = parseArgueOutput(raw, args.mode, args.claims.length);
    if (!out.argument) throw new Error("The model returned an empty reply. Try again.");
    return out;
  },
});

// ─── Verdict — also records ELO/weakness server-side for signed-in users ─────
export const getVerdict = action({
  args: {
    messages: v.array(v.object({ role: v.string(), content: v.string() })),
    claims: v.array(v.string()),
    sideSwitch: v.boolean(),
    ...debateArgs,
  },
  handler: async (
    ctx,
    args
  ): Promise<VerdictResult & { eloResult: { delta: number; newElo: number; newStreak: number; debateId: string } | null }> => {
    const sys = await systemPromptFor(ctx, args, args.claims);
    const messages: ChatMessage[] = [
      ...sanitizeMessages(args.messages),
      { role: "user", content: `ACTION: FINAL_VERDICT${args.sideSwitch ? " (user switched sides midway)" : ""}` },
    ];
    let raw = "";
    try {
      raw = await completeText(sys, messages, 1200, args.model);
    } catch (e) { wrapLLMError(e); }

    const verdict = parseVerdict(raw);
    const failedObjections = parseBlock<any>(stripThinking(raw), "VERDICT")?.failedObjections;

    const userId = await getAuthUserId(ctx);
    let eloResult: { delta: number; newElo: number; newStreak: number; debateId: string } | null = null;
    if (userId) {
      const mode = oneOf(args.mode, MODES, "standard");
      eloResult = await ctx.runMutation(internal.users.recordResult, {
        userId,
        verdict: verdict.verdict,
        scores: { logic: verdict.scores.logic, evidence: verdict.scores.evidence, originality: verdict.scores.originality },
        clarityScore: verdict.clarityScore,
        topic: sanitizeText(args.topic, 200),
        mode,
        stance: oneOf(args.stance, STANCES, "for"),
        difficulty: oneOf(args.difficulty, DIFFICULTIES, "rigorous"),
        transcript: sanitizeMessages(args.messages),
      });
      await ctx.runMutation(internal.weaknessProfiles.update, {
        userId,
        scores: { logic: verdict.scores.logic, evidence: verdict.scores.evidence, originality: verdict.scores.originality },
        weaknesses: verdict.weaknesses,
        overallFeedback: verdict.overallFeedback,
        failedObjections:
          mode === "sales" && Array.isArray(failedObjections)
            ? failedObjections.filter((o: unknown) => typeof o === "string").slice(0, 5).map((o: string) => o.slice(0, 120))
            : undefined,
      });
    }

    return { ...verdict, eloResult };
  },
});

// ─── Sales personas for the UI ───────────────────────────────────────────────
export const getSalesPersonas = action({
  args: {},
  handler: async () =>
    Object.fromEntries(Object.entries(SALES_PERSONAS).map(([k, p]) => [k, { name: p.name, shortDesc: p.shortDesc }])),
});
