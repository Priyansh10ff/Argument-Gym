import { query, internalQuery, internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";

function safeParse<T>(jsonStr: string | undefined, fallback: T): T {
  try {
    if (!jsonStr) return fallback;
    return JSON.parse(jsonStr) as T;
  } catch {
    return fallback;
  }
}

// ─── Read: current user's profile ───────────────────────────────────────────
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    return await ctx.db
      .query("weaknessProfiles")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique();
  },
});

// Internal: used by LLM actions to build the adaptive prompt server-side.
export const getForUser = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("weaknessProfiles")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .unique();
  },
});

const FALLACY_KEYWORDS = [
  "ad hominem",
  "straw man",
  "strawman",
  "slippery slope",
  "false dichotomy",
  "false dilemma",
  "appeal to authority",
  "appeal to emotion",
  "circular",
  "hasty generalization",
  "hasty generalisation",
  "red herring",
  "anecdotal",
  "correlation",
  "non sequitur",
];

// ─── Update after a verdict (internal; scores are 0-100 → stored as 0-10) ───
export const update = internalMutation({
  args: {
    userId: v.id("users"),
    scores: v.object({ logic: v.number(), evidence: v.number(), originality: v.number() }),
    weaknesses: v.array(v.string()),
    overallFeedback: v.string(),
    failedObjections: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("weaknessProfiles")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .unique();

    const s = {
      logic: Math.max(0, Math.min(10, args.scores.logic / 10)),
      evidence: Math.max(0, Math.min(10, args.scores.evidence / 10)),
      originality: Math.max(0, Math.min(10, args.scores.originality / 10)),
    };

    const feedbackText = (args.weaknesses.join(" ") + " " + args.overallFeedback).toLowerCase();
    const found = FALLACY_KEYWORDS.filter((f) => feedbackText.includes(f));

    if (!existing) {
      const fallacyMap: Record<string, number> = {};
      found.forEach((f) => { fallacyMap[f] = 1; });
      const objMap: Record<string, number> = {};
      (args.failedObjections ?? []).forEach((o) => { objMap[o] = 1; });
      await ctx.db.insert("weaknessProfiles", {
        userId: args.userId,
        logicAvg: s.logic,
        evidenceAvg: s.evidence,
        originalityAvg: s.originality,
        totalDebates: 1,
        commonWeaknesses: JSON.stringify(args.weaknesses.slice(0, 5)),
        objectionFailures: JSON.stringify(objMap),
        fallacyHits: JSON.stringify(fallacyMap),
      });
      return;
    }

    const n = existing.totalDebates;
    const newN = n + 1;
    const avg = (old: number, cur: number) => (old * n + cur) / newN;

    const oldW = safeParse<string[]>(existing.commonWeaknesses, []);
    const newW = [...new Set([...args.weaknesses.slice(0, 3), ...oldW])].slice(0, 8);

    const fallacies = safeParse<Record<string, number>>(existing.fallacyHits, {});
    found.forEach((f) => { fallacies[f] = (fallacies[f] || 0) + 1; });

    const objections = safeParse<Record<string, number>>(existing.objectionFailures, {});
    (args.failedObjections ?? []).forEach((o) => { objections[o] = (objections[o] || 0) + 1; });

    await ctx.db.patch(existing._id, {
      logicAvg: avg(existing.logicAvg, s.logic),
      evidenceAvg: avg(existing.evidenceAvg, s.evidence),
      originalityAvg: avg(existing.originalityAvg, s.originality),
      totalDebates: newN,
      commonWeaknesses: JSON.stringify(newW),
      fallacyHits: JSON.stringify(fallacies),
      objectionFailures: JSON.stringify(objections),
    });
  },
});
