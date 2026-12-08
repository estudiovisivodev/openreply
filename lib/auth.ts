import NextAuth, { type NextAuthConfig } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import Nodemailer from "next-auth/providers/nodemailer";
import Resend from "next-auth/providers/resend";
import { createHash, timingSafeEqual } from "node:crypto";
import { PrismaAdapter } from "@auth/prisma-adapter";
import { prisma } from "@/lib/db/client";
import { ensureWorkspaceForUser, getPrimaryWorkspace } from "@/lib/workspace";
import { isEmailAllowedToSignIn } from "@/lib/env";

type AdapterPrismaClient = Parameters<typeof PrismaAdapter>[0];

const emailFrom = process.env.EMAIL_FROM ?? "OpenReply <login@example.com>";
// Setting EMAIL_SERVER switches magic links to your own SMTP server, for
// self-hosters who do not want a third-party mail service. Resend stays the
// default, so an existing deployment is unaffected.
const smtpServer = process.env.EMAIL_SERVER;

/**
 * Provider id the login form has to sign in with. It differs per transport,
 * so it is derived here rather than hardcoded at the call site.
 */
export const EMAIL_PROVIDER_ID = smtpServer ? "nodemailer" : "resend";

/**
 * Password sign-in for a self-hosted instance that has no mail delivery.
 * Magic links are the upstream default, but they need a working mail server,
 * and on an internal instance that is a hard blocker: with no mail, nobody can
 * open the dashboard at all. ADMIN_EMAIL + ADMIN_PASSWORD add a second door.
 *
 * Both unset, nothing changes and only magic links exist.
 */
const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const adminPassword = process.env.ADMIN_PASSWORD;
export const hasPasswordLogin = Boolean(adminEmail && adminPassword);
export const CREDENTIALS_PROVIDER_ID = "password";

/** Compares digests, so the check does not leak the password's length. */
function secretsMatch(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

/**
 * The adapter creates the user row for magic links, and `events.createUser`
 * gives it a workspace. The credentials flow never touches the adapter, so the
 * row and the workspace have to be made here or the first login lands on a
 * dashboard with no workspace.
 */
async function findOrCreateAdminUser(email: string) {
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    await ensureWorkspaceForUser(existing.id, existing.email);
    return existing;
  }

  const created = await prisma.user.create({
    data: { email, emailVerified: new Date() },
  });
  await ensureWorkspaceForUser(created.id, created.email);
  return created;
}

export const authConfig = {
  adapter: PrismaAdapter(prisma as unknown as AdapterPrismaClient),
  providers: [
    smtpServer
      ? Nodemailer({ server: smtpServer, from: emailFrom })
      : Resend({
          apiKey: process.env.RESEND_API_KEY ?? "missing-resend-api-key",
          from: emailFrom,
        }),
    ...(hasPasswordLogin
      ? [
          Credentials({
            id: CREDENTIALS_PROVIDER_ID,
            name: "Password",
            credentials: {
              email: { label: "Email", type: "email" },
              password: { label: "Password", type: "password" },
            },
            async authorize(credentials) {
              const email = String(credentials?.email ?? "")
                .trim()
                .toLowerCase();
              const password = String(credentials?.password ?? "");
              if (!email || !password) return null;

              if (
                !secretsMatch(email, adminEmail as string) ||
                !secretsMatch(password, adminPassword as string)
              ) {
                return null;
              }

              const user = await findOrCreateAdminUser(email);
              return { id: user.id, email: user.email };
            },
          }),
        ]
      : []),
  ],
  callbacks: {
    // Runs before the magic link is sent, so a blocked address never receives
    // one, and again when the link is verified.
    async signIn({ user }) {
      return isEmailAllowedToSignIn(user?.email);
    },
    // Password sign-in forces the JWT strategy, so the id travels on the token
    // instead of the session row. `user` is still what the database strategy
    // passes, so both are read here and either strategy keeps working.
    async jwt({ token, user }) {
      if (user?.id) {
        token.sub = user.id;
      }
      return token;
    },
    async session({ session, user, token }) {
      const userId = user?.id ?? token?.sub;
      if (session.user && userId) {
        session.user.id = userId;
      }
      return session;
    },
  },
  events: {
    async createUser({ user }) {
      if (user.id) {
        await ensureWorkspaceForUser(user.id, user.email);
      }
    },
  },
  pages: {
    signIn: "/login",
    verifyRequest: "/verify-request",
  },
  session: {
    // @auth/core refuses credentials sign-in on the database strategy:
    // "Signing in with credentials only supported if JWT strategy is enabled"
    // (node_modules/@auth/core/lib/utils/assert.js). Magic links work on either.
    strategy: hasPasswordLogin ? "jwt" : "database",
  },
  trustHost: true,
  secret: process.env.NEXTAUTH_SECRET,
} satisfies NextAuthConfig;

export const { handlers, auth, signIn, signOut } = NextAuth(authConfig);

export async function getCurrentUserId(): Promise<string | null> {
  const session = await auth();
  return session?.user?.id ?? null;
}

export async function getCurrentWorkspaceId(): Promise<string | null> {
  const userId = await getCurrentUserId();
  if (!userId) return null;

  const workspace = await getPrimaryWorkspace(userId);
  if (workspace) return workspace.id;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });

  const createdWorkspace = await ensureWorkspaceForUser(userId, user?.email);
  return createdWorkspace.id;
}
