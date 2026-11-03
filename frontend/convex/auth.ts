import { convexAuth } from "@convex-dev/auth/server";
import Google from "@auth/core/providers/google";
import { Anonymous } from "@convex-dev/auth/providers/Anonymous";
import type { MutationCtx } from "./_generated/server";

// Google reads AUTH_GOOGLE_ID / AUTH_GOOGLE_SECRET from the Convex environment.
export const { auth, signIn, signOut, store } = convexAuth({
  providers: [Google, Anonymous],
  callbacks: {
    // Every user row needs the stats columns, so we own user creation.
    async createOrUpdateUser(ctx, args) {
      const db = ctx.db as unknown as MutationCtx["db"];
      const profile = args.profile as {
        name?: string;
        email?: string;
        image?: string;
        isAnonymous?: boolean;
      };

      if (args.existingUserId) {
        await db.patch(args.existingUserId, {
          ...(profile.name ? { name: profile.name } : {}),
          ...(profile.email ? { email: profile.email } : {}),
          ...(profile.image ? { image: profile.image } : {}),
        });
        return args.existingUserId;
      }

      // Link a Google sign-in to an existing row with the same verified email.
      if (profile.email && args.type === "oauth") {
        const byEmail = await db
          .query("users")
          .withIndex("email", (q) => q.eq("email", profile.email!))
          .first();
        if (byEmail) {
          await db.patch(byEmail._id, {
            name: profile.name ?? byEmail.name,
            image: profile.image ?? byEmail.image,
            emailVerificationTime: Date.now(),
            isAnonymous: false,
          });
          return byEmail._id;
        }
      }

      return await db.insert("users", {
        name: profile.name ?? (profile.isAnonymous ? "Anonymous" : undefined),
        email: profile.email,
        image: profile.image,
        isAnonymous: profile.isAnonymous ?? false,
        emailVerificationTime: args.type === "oauth" && profile.email ? Date.now() : undefined,
        elo: 1200,
        wins: 0,
        losses: 0,
        draws: 0,
        streak: 0,
        bestStreak: 0,
        totalDebates: 0,
        achievements: [],
      });
    },
  },
});
