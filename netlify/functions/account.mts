import { eq } from "drizzle-orm";
import type { Config } from "@netlify/functions";
import { db } from "../../db/index.js";
import { users, type Role } from "../../db/schema.js";
import {
  createSession,
  destroySession,
  hashPassword,
  publicUser,
  requireUser,
  verifyPassword,
} from "../../server/auth.js";
import { signupConfirmation, sendEmail } from "../../server/email.js";
import { HttpError, json, readJson, requireString, router } from "../../server/http.js";

// Email/password accounts. Pi sign-in lives in /api/auth/pi.
//
// Rules enforced here:
//  - only self-service roles can be created (a user can never grant themselves
//    MERCHANT or admin powers),
//  - passwords are stored only as scrypt hashes (server/auth.ts),
//  - the confirmation email is sent server-side, so the browser never posts
//    personal data to a third-party script.

const SELF_SERVICE_ROLES = new Set<Role>(["CUSTOMER", "TAXI_CAPTAIN"]);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const headers = { "Cache-Control": "no-store" };

// Best-effort brute-force brake. Serverless instances are short-lived, so this
// slows repeated guessing down; a real deployment should add an edge rate limit.
const failures = new Map<string, { count: number; startedAt: number }>();
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILURES = 8;

function registerFailure(key: string) {
  const now = Date.now();
  const entry = failures.get(key);
  if (!entry || now - entry.startedAt > FAILURE_WINDOW_MS) {
    failures.set(key, { count: 1, startedAt: now });
    return;
  }
  entry.count += 1;
}

function isBlocked(key: string): boolean {
  const entry = failures.get(key);
  if (!entry) return false;
  if (Date.now() - entry.startedAt > FAILURE_WINDOW_MS) {
    failures.delete(key);
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

function assertSameOrigin(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin) throw new HttpError(403, "Invalid origin");
}

function readEmail(value: unknown): string {
  const email = requireString(value, "email", 255).toLowerCase();
  if (!EMAIL_PATTERN.test(email)) throw new HttpError(400, "Enter a valid email address");
  return email;
}

const handler = router([
  ["POST", "/api/account/register", async (req) => {
    assertSameOrigin(req);
    const body = await readJson<Record<string, unknown>>(req);
    const name = requireString(body.name, "name", 100);
    const email = readEmail(body.email);
    const password = requireString(body.password, "password", MAX_PASSWORD);
    if (password.length < MIN_PASSWORD) {
      throw new HttpError(400, `Password must be at least ${MIN_PASSWORD} characters`);
    }
    const role = requireString(body.role ?? "CUSTOMER", "role", 20).toUpperCase() as Role;
    if (!SELF_SERVICE_ROLES.has(role)) throw new HttpError(400, "Unsupported account type");

    const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (existing) throw new HttpError(409, "This email is already registered");

    const passwordHash = await hashPassword(password);
    let user;
    try {
      [user] = await db.insert(users).values({ username: name, email, passwordHash, role }).returning();
    } catch {
      // Unique index on users.email: a concurrent signup won the race.
      throw new HttpError(409, "This email is already registered");
    }

    const sessionToken = await createSession(user.id);
    const mail = signupConfirmation(name, role);
    const confirmationEmail = await sendEmail(email, mail.subject, mail.text);

    return json({ sessionToken, user: publicUser(user), confirmationEmail }, 201);
  }],

  ["POST", "/api/account/login", async (req) => {
    assertSameOrigin(req);
    const body = await readJson<Record<string, unknown>>(req);
    const email = readEmail(body.email);
    const password = requireString(body.password, "password", MAX_PASSWORD);

    if (isBlocked(email)) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");

    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    // Same message for unknown email and wrong password: no account enumeration.
    const invalid = new HttpError(401, "Wrong email or password");
    if (!user?.passwordHash) {
      registerFailure(email);
      throw invalid;
    }
    const ok = await verifyPassword(password, user.passwordHash);
    if (!ok) {
      registerFailure(email);
      throw invalid;
    }

    failures.delete(email);
    const sessionToken = await createSession(user.id);
    return json({ sessionToken, user: publicUser(user) });
  }],

  ["POST", "/api/account/logout", async (req) => {
    assertSameOrigin(req);
    await destroySession(req);
    return json({ ok: true });
  }],

  ["GET", "/api/account/me", async (req) => {
    const user = await requireUser(req);
    return json({ user: publicUser(user) });
  }],
]);

export default async (req: Request) => {
  const response = await handler(req);
  response.headers.set("Cache-Control", headers["Cache-Control"]);
  return response;
};

export const config: Config = { path: "/api/account/*" };
