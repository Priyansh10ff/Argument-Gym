import { query, mutation, internalMutation, QueryCtx, MutationCtx } from "./_generated/server";
import { v } from "convex/values";
import { Id, Doc } from "./_generated/dataModel";
import { getAuthUserId } from "@convex-dev/auth/server";
import { todayIST } from "./dates";

// ─── Helpers ────────────────────────────────────────────────────────────────
export async function requireUser(ctx: QueryCtx | MutationCtx): Promise<Doc<"users">> {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new Error("Not signed in");
  const user = await ctx.db.get(userId);
  if (!user) throw new Error("User not found");
  return user;
}

export function publicUser(u: Doc<"users">) {
  return {
    _id: u._id,
    name: u.name || "Anonymous",
    image: u.image ?? null,
    isAnonymous: u.isAnonymous ?? false,
    elo: u.elo,
    wins: u.wins,
    losses: u.losses,
    draws: u.draws,
    streak: u.streak,
    bestStreak: u.bestStreak,
    totalDebates: u.totalDebates,
    achievements: u.achievements ?? [],
  };
}

// ─── Current user ───────────────────────────────────────────────────────────
export const me = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const user = await ctx.db.get(userId);
    if (!user) return null;
    return { ...publicUser(user), email: user.email ?? null };
  },
});

export const setName = mutation({
  args: { name: v.string() },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const name = args.name.trim().slice(0, 24);
    if (!name) return;
    await ctx.db.patch(user._id, { name });
  },
});

// ─── Anonymous → Google merge ───────────────────────────────────────────────
// 1. While still anonymous, the client asks for a merge token.
// 2. Client signs in with Google (new session).
// 3. Client calls claimMerge with the token; stats move to the Google user.
export const createMergeToken = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    if (!user.isAnonymous) return null;
    const token = crypto.randomUUID();
    await ctx.db.patch(user._id, { mergeToken: token });
    return token;
  },
});

export const claimMerge = mutation({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    const target = await requireUser(ctx);
    if (target.isAnonymous) throw new Error("Sign in with Google first");

    const source = await ctx.db
      .query("users")
      .withIndex("by_mergeToken", (q) => q.eq("mergeToken", args.token))
      .unique();
    if (!source || source._id === target._id) return false;

    // If the Google account is brand new, take the anonymous stats wholesale.
    const fresh = target.totalDebates === 0;
    await ctx.db.patch(target._id, {
      elo: fresh ? source.elo : Math.max(target.elo, source.elo),
      wins: target.wins + source.wins,
      losses: target.losses + source.losses,
      draws: target.draws + source.draws,
      streak: fresh ? source.streak : target.streak,
      bestStreak: Math.max(target.bestStreak, source.bestStreak),
      totalDebates: target.totalDebates + source.totalDebates,
      achievements: [...new Set([...(target.achievements ?? []), ...(source.achievements ?? [])])],
      name: target.name && target.name !== "Anonymous" ? target.name : source.name,
    });

    const debates = await ctx.db
      .query("debates")
      .withIndex("by_userId", (q) => q.eq("userId", source._id))
      .collect();
    for (const d of debates) await ctx.db.patch(d._id, { userId: target._id });

    const sourceWp = await ctx.db
      .query("weaknessProfiles")
      .withIndex("by_userId", (q) => q.eq("userId", source._id))
      .unique();
    if (sourceWp) {
      const targetWp = await ctx.db
        .query("weaknessProfiles")
        .withIndex("by_userId", (q) => q.eq("userId", target._id))
        .unique();
      if (!targetWp) await ctx.db.patch(sourceWp._id, { userId: target._id });
      else await ctx.db.delete(sourceWp._id);
    }

    // Remove the anonymous user's auth rows and the user itself.
    const accounts = await ctx.db
      .query("authAccounts")
      .withIndex("userIdAndProvider", (q) => q.eq("userId", source._id))
      .collect();
    for (const a of accounts) await ctx.db.delete(a._id);
    const sessions = await ctx.db
      .query("authSessions")
      .withIndex("userId", (q) => q.eq("userId", source._id))
      .collect();
    for (const s of sessions) await ctx.db.delete(s._id);
    await ctx.db.delete(source._id);
    return true;
  },
});

// ─── Stats / profile page ───────────────────────────────────────────────────
export const getUserStats = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const user = await ctx.db.get(userId);
    if (!user) return null;

    const history = await ctx.db
      .query("debates")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .order("desc")
      .take(20);

    // Rank among non-anonymous users. Bounded: we only count up to 1000 above.
    const better = await ctx.db
      .query("users")
      .withIndex("by_elo", (q) => q.gt("elo", user.elo))
      .take(1000);
    const rank = better.filter((u) => !u.isAnonymous).length + 1;

    return {
      ...publicUser(user),
      email: user.email ?? null,
      history: history.map((d) => ({
        _id: d._id,
        date: d.date,
        topic: d.topic,
        mode: d.mode,
        verdict: d.verdict,
        eloDelta: d.eloDelta,
        isPublic: d.isPublic ?? false,
      })),
      rank: user.isAnonymous ? null : rank,
    };
  },
});

export const setDebatePublic = mutation({
  args: { debateId: v.id("debates"), isPublic: v.boolean() },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const d = await ctx.db.get(args.debateId);
    if (!d || d.userId !== user._id) throw new Error("Not your debate");
    await ctx.db.patch(d._id, { isPublic: args.isPublic });
  },
});

// ─── Record a finished debate (internal: called by the verdict action) ───────
const K_BY_DIFFICULTY: Record<string, number> = { casual: 16, rigorous: 24, brutal: 32 };
const AI_ELO_BY_DIFFICULTY: Record<string, number> = { casual: 1400, rigorous: 1700, brutal: 2000 };

export const recordResult = internalMutation({
  args: {
    userId: v.id("users"),
    verdict: v.union(v.literal("Won"), v.literal("Lost"), v.literal("Draw")),
    scores: v.object({ logic: v.number(), evidence: v.number(), originality: v.number() }), // 0-100
    clarityScore: v.optional(v.number()),
    topic: v.string(),
    mode: v.string(),
    stance: v.string(),
    difficulty: v.string(),
    transcript: v.array(v.object({ role: v.string(), content: v.string() })),
  },
  handler: async (ctx, args) => {
    const user = await ctx.db.get(args.userId);
    if (!user) throw new Error("User not found");

    const K = K_BY_DIFFICULTY[args.difficulty] ?? 24;
    const aiElo = AI_ELO_BY_DIFFICULTY[args.difficulty] ?? 1700;
    const expect = 1 / (1 + Math.pow(10, (aiElo - user.elo) / 400));
    const actual = args.verdict === "Won" ? 1 : args.verdict === "Draw" ? 0.5 : 0;
    const delta = Math.round(K * (actual - expect));
    const newElo = Math.max(100, user.elo + delta);

    const newStreak = args.verdict === "Won" ? user.streak + 1 : 0;
    const totalDebates = user.totalDebates + 1;
    const achievements = [...(user.achievements ?? [])];
    const add = (a: string) => { if (!achievements.includes(a)) achievements.push(a); };
    if (args.verdict === "Won" && args.scores.logic >= 95) add("Flawless Victory");
    if (newStreak >= 10) add("Unstoppable");
    if (totalDebates >= 10) add("Veteran");

    await ctx.db.patch(user._id, {
      elo: newElo,
      wins: user.wins + (args.verdict === "Won" ? 1 : 0),
      losses: user.losses + (args.verdict === "Lost" ? 1 : 0),
      draws: user.draws + (args.verdict === "Draw" ? 1 : 0),
      streak: newStreak,
      bestStreak: Math.max(user.bestStreak, newStreak),
      totalDebates,
      achievements,
    });

    const debateId = await ctx.db.insert("debates", {
      userId: user._id,
      date: todayIST(),
      eloDelta: delta,
      topic: args.topic,
      stance: args.stance,
      difficulty: args.difficulty,
      verdict: args.verdict,
      mode: args.mode,
      logicScore: args.scores.logic,
      evidenceScore: args.scores.evidence,
      originalityScore: args.scores.originality,
      clarityScore: args.clarityScore,
      transcript: args.transcript,
      isPublic: false,
    });

    return { delta, newElo, newStreak, debateId };
  },
});

// ─── Leaderboard ────────────────────────────────────────────────────────────
export const getLeaderboard = query({
  args: {},
  handler: async (ctx) => {
    const top = await ctx.db.query("users").withIndex("by_elo").order("desc").take(150);
    const global = top
      .filter((u) => !u.isAnonymous && u.totalDebates > 0)
      .slice(0, 50)
      .map((u) => ({
        id: u._id,
        name: u.name || "Anonymous",
        elo: u.elo,
        wins: u.wins,
        losses: u.losses,
        draws: u.draws,
        streak: u.streak,
        bestStreak: u.bestStreak,
        totalDebates: u.totalDebates,
      }));

    const today = todayIST();
    const todayDebates = await ctx.db
      .query("debates")
      .withIndex("by_date", (q) => q.eq("date", today))
      .take(2000);

    const dailyMap = new Map<string, { userId: Id<"users">; delta: number; count: number }>();
    for (const d of todayDebates) {
      const e = dailyMap.get(d.userId);
      if (e) { e.delta += d.eloDelta; e.count += 1; }
      else dailyMap.set(d.userId, { userId: d.userId, delta: d.eloDelta, count: 1 });
    }
    const entries = Array.from(dailyMap.values()).sort((a, b) => b.delta - a.delta).slice(0, 50);
    const daily = (
      await Promise.all(
        entries.map(async (e) => {
          const u = await ctx.db.get(e.userId);
          if (!u || u.isAnonymous) return null;
          return { id: e.userId, name: u.name || "Anonymous", elo: u.elo, daily_delta: e.delta, daily_debates: e.count };
        })
      )
    ).filter((x): x is NonNullable<typeof x> => x !== null);

    return { global, daily };
  },
});
