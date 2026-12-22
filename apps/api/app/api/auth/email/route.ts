import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";

const TOKEN_TTL_MS = 10 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_SEND_PER_ACCOUNT = 5;
const MAX_SEND_PER_NETWORK = 20;
const MAX_VERIFY_PER_ACCOUNT = 10;
const MAX_VERIFY_PER_NETWORK = 40;

interface ChallengeRecord {
  tokenHash: string;
  account: string;
  email: string;
  expiresAt: number;
  used: boolean;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const challenges = new Map<string, ChallengeRecord>();
const rateBuckets = new Map<string, RateBucket>();

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function getNetworkKey(req: NextRequest): string {
  const forwarded = req.headers.get("x-forwarded-for");
  const ip = forwarded?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "unknown";
  return `net:${ip}`;
}

function checkRateLimit(key: string, limit: number): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (bucket.count >= limit) {
    return false;
  }
  bucket.count += 1;
  return true;
}

function pruneExpired(): void {
  const now = Date.now();
  for (const [key, record] of challenges) {
    if (record.expiresAt <= now || record.used) {
      challenges.delete(key);
    }
  }
  for (const [key, bucket] of rateBuckets) {
    if (bucket.resetAt <= now) {
      rateBuckets.delete(key);
    }
  }
}

function errorResponse(code: string, message: string, status: number): NextResponse {
  return NextResponse.json({ ok: false, error: { code, message } }, { status });
}

async function deliverEmail(email: string, token: string): Promise<boolean> {
  const providerUrl = process.env.EMAIL_PROVIDER_URL;
  if (!providerUrl) {
    return false;
  }
  try {
    const res = await fetch(providerUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: email, token }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  pruneExpired();

  let body: { account?: string; email?: string };
  try {
    body = await req.json();
  } catch {
    return errorResponse("invalid_request", "Request body must be valid JSON.", 400);
  }

  const account = typeof body.account === "string" ? body.account.trim() : "";
  const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";

  if (!account || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return errorResponse("invalid_request", "A valid account and email are required.", 400);
  }

  const networkKey = getNetworkKey(req);
  const accountKey = `send:acct:${account}`;
  const networkSendKey = `send:${networkKey}`;

  if (!checkRateLimit(accountKey, MAX_SEND_PER_ACCOUNT) || !checkRateLimit(networkSendKey, MAX_SEND_PER_NETWORK)) {
    return errorResponse("rate_limited", "Too many verification requests. Please try again later.", 429);
  }

  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashToken(token);
  const expiresAt = Date.now() + TOKEN_TTL_MS;

  challenges.set(tokenHash, { tokenHash, account, email, expiresAt, used: false });

  const delivered = await deliverEmail(email, token);
  if (!delivered) {
    challenges.delete(tokenHash);
    return errorResponse("delivery_failed", "Unable to send verification email. Please try again later.", 503);
  }

  return NextResponse.json({ ok: true, expiresAt }, { status: 200 });
}

export async function PUT(req: NextRequest): Promise<NextResponse> {
  pruneExpired();

  let body: { token?: string; account?: string };
  try {
    body = await req.json();
  } catch {
    return errorResponse("invalid_request", "Request body must be valid JSON.", 400);
  }

  const token = typeof body.token === "string" ? body.token.trim() : "";
  const account = typeof body.account === "string" ? body.account.trim() : "";

  if (!token || !account) {
    return errorResponse("invalid_request", "A token and account are required.", 400);
  }

  const networkKey = getNetworkKey(req);
  const accountKey = `verify:acct:${account}`;
  const networkVerifyKey = `verify:${networkKey}`;

  if (!checkRateLimit(accountKey, MAX_VERIFY_PER_ACCOUNT) || !checkRateLimit(networkVerifyKey, MAX_VERIFY_PER_NETWORK)) {
    return errorResponse("rate_limited", "Too many verification attempts. Please try again later.", 429);
  }

  const tokenHash = hashToken(token);
  const record = challenges.get(tokenHash);

  if (!record) {
    return errorResponse("invalid_token", "Verification token is invalid.", 400);
  }

  if (record.account !== account) {
    return errorResponse("invalid_token", "Verification token is invalid.", 400);
  }

  if (record.used) {
    return errorResponse("token_reused", "Verification token has already been used.", 409);
  }

  if (record.expiresAt <= Date.now()) {
    challenges.delete(tokenHash);
    return errorResponse("token_expired", "Verification token has expired. Please request a new one.", 410);
  }

  record.used = true;
  challenges.delete(tokenHash);

  return NextResponse.json({ ok: true, account: record.account, email: record.email }, { status: 200 });
}
