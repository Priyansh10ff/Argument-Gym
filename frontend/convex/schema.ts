import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { authTables } from "@convex-dev/auth/server";

const scoreTriple = v.object({
  logic: v.number(),
  evidence: v.number(),
  originality: v.number(),
  feedback: v.string(),
});

export default defineSchema({
  ...authTables,

  // ─── Users ───────────────────────────────────────────────────────────────────
  // Managed by Convex Auth (anonymous + Google). The auth fields must stay
  // optional and the "email"/"phone" indexes must keep their names.
  users: defineTable({
    name: v.optional(v.string()),
    email: v.optional(v.string()),
    image: v.optional(v.string()),
    emailVerificationTime: v.optional(v.number()),
    phone: v.optional(v.string()),
    phoneVerificationTime: v.optional(v.number()),
    isAnonymous: v.optional(v.boolean()),
    // ELO & Stats
    elo: v.number(),
    wins: v.number(),
    losses: v.number(),
    draws: v.number(),
    streak: v.number(),
    bestStreak: v.number(),
    totalDebates: v.number(),
    achievements: v.optional(v.array(v.string())),
    // One-time token used to merge an anonymous account into a Google one
    mergeToken: v.optional(v.string()),
  })
    .index("email", ["email"])
    .index("phone", ["phone"])
    .index("by_elo", ["elo"])
    .index("by_mergeToken", ["mergeToken"]),

  // ─── Debate History ──────────────────────────────────────────────────────────
  debates: defineTable({
    userId: v.id("users"),
    date: v.string(), // YYYY-MM-DD (IST)
    eloDelta: v.number(),
    topic: v.string(),
    stance: v.optional(v.string()),
    difficulty: v.optional(v.string()),
    verdict: v.string(),
    mode: v.string(),
    // All 0-100
    logicScore: v.number(),
    evidenceScore: v.number(),
    originalityScore: v.number(),
    clarityScore: v.optional(v.number()),
    transcript: v.optional(v.array(v.object({ role: v.string(), content: v.string() }))),
    isPublic: v.optional(v.boolean()),
  })
    .index("by_userId", ["userId"])
    .index("by_userId_date", ["userId", "date"])
    .index("by_date", ["date"]),

  // ─── Weakness Profiles (adaptive AI) — averages are 0-10 ────────────────────
  weaknessProfiles: defineTable({
    userId: v.id("users"),
    logicAvg: v.number(),
    evidenceAvg: v.number(),
    originalityAvg: v.number(),
    totalDebates: v.number(),
    commonWeaknesses: v.string(),   // JSON array string
    objectionFailures: v.string(),  // JSON object string
    fallacyHits: v.string(),        // JSON object string
  }).index("by_userId", ["userId"]),

  // ─── HvH Rooms ──────────────────────────────────────────────────────────────
  rooms: defineTable({
    roomCode: v.string(),
    topic: v.string(),
    status: v.union(
      v.literal("waiting"),
      v.literal("active"),
      v.literal("finished"),
      v.literal("abandoned")
    ),
    hostId: v.string(),
    isPublic: v.boolean(),
    // Players — parallel arrays (max 2). Ids are Convex user ids.
    playerIds: v.array(v.string()),
    playerNames: v.array(v.string()),
    playerStances: v.array(v.string()),
    spectatorCount: v.number(),
    // Index (1 or 2) of the player whose turn it is
    turn: v.optional(v.number()),
    messageCount: v.optional(v.number()),
    lastActivity: v.optional(v.number()),
    verdict: v.optional(v.any()),
    verdictPending: v.optional(v.boolean()),
    verdictError: v.optional(v.string()),
  })
    .index("by_roomCode", ["roomCode"])
    .index("by_status", ["status"])
    .index("by_isPublic_status", ["isPublic", "status"]),

  // ─── Room Messages ──────────────────────────────────────────────────────────
  roomMessages: defineTable({
    roomId: v.id("rooms"),
    playerId: v.string(),
    playerName: v.string(),
    playerIndex: v.number(),
    text: v.string(),
  }).index("by_roomId", ["roomId"]),

  // ─── Room AI Analyses ───────────────────────────────────────────────────────
  roomAnalyses: defineTable({
    roomId: v.id("rooms"),
    round: v.number(),
    player1: scoreTriple,
    player2: scoreTriple,
    roundWinner: v.string(),
    momentum: v.string(),
    keyInsight: v.string(),
  }).index("by_roomId", ["roomId"]).index("by_roomId_round", ["roomId", "round"]),

  // ─── Daily Topics ──────────────────────────────────────────────────────────
  dailyTopics: defineTable({
    date: v.string(), // "YYYY-MM-DD" (IST)
    topic: v.string(),
  }).index("by_date", ["date"]),
});
