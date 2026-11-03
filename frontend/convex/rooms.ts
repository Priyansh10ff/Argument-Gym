import { query, mutation, internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { requireUser } from "./users";
import { Doc } from "./_generated/dataModel";

const ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_MESSAGE_LEN = 2000;
const MIN_MESSAGES_FOR_VERDICT = 4;

function publicRoom(r: Doc<"rooms">) {
  return {
    _id: r._id,
    _creationTime: r._creationTime,
    roomCode: r.roomCode,
    topic: r.topic,
    status: r.status,
    hostId: r.hostId,
    isPublic: r.isPublic,
    playerIds: r.playerIds,
    playerNames: r.playerNames,
    playerStances: r.playerStances,
    spectatorCount: r.spectatorCount,
    turn: r.turn ?? 1,
    messageCount: r.messageCount ?? 0,
    verdict: r.verdict ?? null,
    verdictPending: r.verdictPending ?? false,
    verdictError: r.verdictError ?? null,
  };
}

// ─── Create Room ────────────────────────────────────────────────────────────
export const createRoom = mutation({
  args: { topic: v.string(), isPublic: v.boolean() },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const topic = args.topic.trim().slice(0, 200);
    if (!topic) throw new Error("Topic required");

    let roomCode = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      roomCode = Array.from({ length: 8 }, () => ROOM_CODE_CHARS[Math.floor(Math.random() * ROOM_CODE_CHARS.length)]).join("");
      const clash = await ctx.db.query("rooms").withIndex("by_roomCode", (q) => q.eq("roomCode", roomCode)).unique();
      if (!clash) break;
    }

    const roomId = await ctx.db.insert("rooms", {
      roomCode,
      topic,
      status: "waiting",
      hostId: user._id,
      isPublic: args.isPublic,
      playerIds: [user._id],
      playerNames: [user.name || "Anonymous"],
      playerStances: ["for"],
      spectatorCount: 0,
      turn: 1,
      messageCount: 0,
      lastActivity: Date.now(),
    });
    return { roomId, roomCode };
  },
});

// ─── Join Room ──────────────────────────────────────────────────────────────
export const joinRoom = mutation({
  args: { roomCode: v.string() },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const room = await ctx.db
      .query("rooms")
      .withIndex("by_roomCode", (q) => q.eq("roomCode", args.roomCode.trim().toUpperCase()))
      .unique();
    if (!room) throw new Error("Room not found");
    if (room.playerIds.includes(user._id)) return publicRoom(room);
    if (room.status !== "waiting") throw new Error("This debate has already started");
    if (room.playerIds.length >= 2) throw new Error("Room is full");

    await ctx.db.patch(room._id, {
      playerIds: [...room.playerIds, user._id],
      playerNames: [...room.playerNames, user.name || "Anonymous"],
      playerStances: [...room.playerStances, "against"],
      status: "active",
      turn: 1,
      lastActivity: Date.now(),
    });
    return publicRoom((await ctx.db.get(room._id))!);
  },
});

export const getRoomByCode = query({
  args: { roomCode: v.string() },
  handler: async (ctx, args) => {
    const room = await ctx.db
      .query("rooms")
      .withIndex("by_roomCode", (q) => q.eq("roomCode", args.roomCode.trim().toUpperCase()))
      .unique();
    return room ? publicRoom(room) : null;
  },
});

export const getRoom = query({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args) => {
    const room = await ctx.db.get(args.roomId);
    return room ? publicRoom(room) : null;
  },
});

// ─── Public Lobby (indexed, no table scan) ──────────────────────────────────
export const getPublicLobby = query({
  args: {},
  handler: async (ctx) => {
    const waiting = await ctx.db
      .query("rooms")
      .withIndex("by_isPublic_status", (q) => q.eq("isPublic", true).eq("status", "waiting"))
      .order("desc")
      .take(30);
    const active = await ctx.db
      .query("rooms")
      .withIndex("by_isPublic_status", (q) => q.eq("isPublic", true).eq("status", "active"))
      .order("desc")
      .take(30);
    return [...waiting, ...active]
      .sort((a, b) => b._creationTime - a._creationTime)
      .map((r) => ({
        _id: r._id,
        roomCode: r.roomCode,
        topic: r.topic,
        status: r.status,
        playerCount: r.playerIds.length,
        playerNames: r.playerNames,
        spectatorCount: r.spectatorCount,
        createdAt: r._creationTime,
      }));
  },
});

// ─── Messages ───────────────────────────────────────────────────────────────
export const addMessage = mutation({
  args: { roomId: v.id("rooms"), text: v.string() },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const room = await ctx.db.get(args.roomId);
    if (!room) throw new Error("Room not found");
    if (room.status !== "active") throw new Error("Debate is not active");

    const idx = room.playerIds.indexOf(user._id);
    if (idx === -1) throw new Error("You are not a player in this room");
    const playerIndex = idx + 1;
    const turn = room.turn ?? 1;
    if (turn !== playerIndex) throw new Error("Wait for your turn");

    const text = args.text.trim().slice(0, MAX_MESSAGE_LEN);
    if (!text) return;

    await ctx.db.insert("roomMessages", {
      roomId: room._id,
      playerId: user._id,
      playerName: user.name || "Anonymous",
      playerIndex,
      text,
    });
    const messageCount = (room.messageCount ?? 0) + 1;
    await ctx.db.patch(room._id, {
      turn: playerIndex === 1 ? 2 : 1,
      messageCount,
      lastActivity: Date.now(),
    });

    // After every complete exchange (P1 then P2) score it once, server-side.
    if (playerIndex === 2) {
      await ctx.scheduler.runAfter(0, internal.roomsAi.monitorRound, {
        roomId: room._id,
        round: Math.floor(messageCount / 2),
      });
    }
  },
});

export const getMessages = query({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args) =>
    await ctx.db.query("roomMessages").withIndex("by_roomId", (q) => q.eq("roomId", args.roomId)).collect(),
});

export const getAnalyses = query({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args) =>
    await ctx.db.query("roomAnalyses").withIndex("by_roomId", (q) => q.eq("roomId", args.roomId)).collect(),
});

// Internal helpers for the AI actions
export const getRoomInternal = internalQuery({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args): Promise<{ room: Doc<"rooms">; messages: Doc<"roomMessages">[] } | null> => {
    const room = await ctx.db.get(args.roomId);
    if (!room) return null;
    const messages = await ctx.db.query("roomMessages").withIndex("by_roomId", (q) => q.eq("roomId", args.roomId)).collect();
    return { room, messages };
  },
});

export const addAnalysis = internalMutation({
  args: {
    roomId: v.id("rooms"),
    round: v.number(),
    player1: v.object({ logic: v.number(), evidence: v.number(), originality: v.number(), feedback: v.string() }),
    player2: v.object({ logic: v.number(), evidence: v.number(), originality: v.number(), feedback: v.string() }),
    roundWinner: v.string(),
    momentum: v.string(),
    keyInsight: v.string(),
  },
  handler: async (ctx, args) => {
    const dup = await ctx.db
      .query("roomAnalyses")
      .withIndex("by_roomId_round", (q) => q.eq("roomId", args.roomId).eq("round", args.round))
      .first();
    if (dup) return;
    await ctx.db.insert("roomAnalyses", args);
  },
});

// ─── Verdict ────────────────────────────────────────────────────────────────
export const requestVerdict = mutation({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const room = await ctx.db.get(args.roomId);
    if (!room) throw new Error("Room not found");
    if (!room.playerIds.includes(user._id)) throw new Error("Only players can request a verdict");
    if (room.status !== "active") throw new Error("Debate is not active");
    if ((room.messageCount ?? 0) < MIN_MESSAGES_FOR_VERDICT) throw new Error("Debate a little longer first");
    if (room.verdictPending) return;
    await ctx.db.patch(room._id, { verdictPending: true, verdictError: undefined });
    await ctx.scheduler.runAfter(0, internal.roomsAi.judgeRoom, { roomId: room._id });
  },
});

export const setVerdict = internalMutation({
  args: { roomId: v.id("rooms"), verdict: v.optional(v.any()), error: v.optional(v.string()) },
  handler: async (ctx, args) => {
    if (args.verdict) {
      await ctx.db.patch(args.roomId, { verdict: args.verdict, verdictPending: false, status: "finished", verdictError: undefined });
    } else {
      // Keep the room active so the players can retry.
      await ctx.db.patch(args.roomId, { verdictPending: false, verdictError: args.error ?? "Verdict failed" });
    }
  },
});

// ─── Spectators (per-session heartbeat; cron trims the count) ───────────────
export const addSpectator = mutation({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args) => {
    const room = await ctx.db.get(args.roomId);
    if (room) await ctx.db.patch(args.roomId, { spectatorCount: room.spectatorCount + 1 });
  },
});

export const removeSpectator = mutation({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args) => {
    const room = await ctx.db.get(args.roomId);
    if (room) await ctx.db.patch(args.roomId, { spectatorCount: Math.max(0, room.spectatorCount - 1) });
  },
});

// ─── Cron: abandon idle rooms, reset spectator counts on finished rooms ──────
export const abandonExpiredRooms = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - 3 * 60 * 60 * 1000;
    let abandoned = 0;
    for (const status of ["waiting", "active"] as const) {
      const rooms = await ctx.db.query("rooms").withIndex("by_status", (q) => q.eq("status", status)).take(500);
      for (const room of rooms) {
        const last = room.lastActivity ?? room._creationTime;
        if (last < cutoff) {
          await ctx.db.patch(room._id, { status: "abandoned", spectatorCount: 0 });
          abandoned++;
        }
      }
    }
    return { abandoned };
  },
});
