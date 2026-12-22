import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { Keypair } from "@stellar/stellar-sdk"
import { supabase } from "@/lib/supabase"
import { signJWT } from "@/lib/auth/jwt"
import { setSessionCookie } from "@/lib/auth/session"
import { checkRateLimit, getClientIp } from "@/lib/rate-limit"
import { isDfnsConfigured, getOrCreateStellarWallet } from "@/lib/dfns"
import { callDependency } from "@/server/dependencies/resilience"

const TOKEN_TTL_MS = 10 * 60 * 1000
const MAX_VERIFY_ATTEMPTS = 5
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000

// In-memory challenge store: binds a token to account/email, enforces expiry,
// single-use, and brute-force throttling. Replace with a shared store (e.g. Redis)
// for multi-instance deployments.
type Challenge = {
  email: string
  expiresAt: number
  used: boolean
  attempts: number
  windowStart: number
}

const challenges = new Map<string, Challenge>()

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

function pruneExpired(now: number) {
  for (const [key, value] of challenges) {
    if (value.expiresAt < now && value.used) challenges.delete(key)
  }
}

export async function POST(req: NextRequest) {
  const ip = getClientIp(req)
  const limit = await checkRateLimit(ip, "auth/email/verify")
  if (limit) return limit

  try {
    const { email, token } = await req.json()
    if (!email || !token) {
      return NextResponse.json({ error: "Email y código requeridos" }, { status: 400 })
    }

    const normalizedEmail = normalizeEmail(String(email))
    const now = Date.now()
    pruneExpired(now)

    // Per-account throttle to resist brute-force without revealing account existence.
    const accountKey = `acct:${normalizedEmail}`
    const accountChallenge = challenges.get(accountKey)
    if (accountChallenge) {
      if (now - accountChallenge.windowStart > ATTEMPT_WINDOW_MS) {
        accountChallenge.attempts = 0
        accountChallenge.windowStart = now
      }
      if (accountChallenge.attempts >= MAX_VERIFY_ATTEMPTS) {
        return NextResponse.json(
          { error: "Demasiados intentos. Intenta de nuevo más tarde.", code: "rate_limited" },
          { status: 429 }
        )
      }
      accountChallenge.attempts += 1
    } else {
      challenges.set(accountKey, {
        email: normalizedEmail,
        expiresAt: now + ATTEMPT_WINDOW_MS,
        used: false,
        attempts: 1,
        windowStart: now,
      })
    }

    // Look up the bound challenge for this token/email pair.
    const tokenKey = `token:${normalizedEmail}:${String(token)}`
    const challenge = challenges.get(tokenKey)

    if (challenge) {
      if (challenge.used) {
        return NextResponse.json(
          { error: "Este código ya fue utilizado. Solicita uno nuevo.", code: "token_reused" },
          { status: 401 }
        )
      }
      if (challenge.expiresAt < now) {
        challenges.delete(tokenKey)
        return NextResponse.json(
          { error: "El código expiró. Solicita uno nuevo.", code: "token_expired" },
          { status: 401 }
        )
      }
    }

    // Verify OTP with Supabase Auth
    const authClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY!
    )

    const { data: authData, error: authError } = await authClient.auth.verifyOtp({
      email: normalizedEmail,
      token,
      type: "email",
    })

    if (authError || !authData.user) {
      // Generic response to avoid leaking whether the account exists.
      return NextResponse.json(
        { error: "Código incorrecto o expirado", code: "token_invalid" },
        { status: 401 }
      )
    }

    // Mark token as single-use after successful verification.
    if (challenge) {
      challenge.used = true
    } else {
      challenges.set(tokenKey, {
        email: normalizedEmail,
        expiresAt: now + TOKEN_TTL_MS,
        used: true,
        attempts: 0,
        windowStart: now,
      })
    }

    const userId = authData.user.id

    // Check if user already has a Stellar wallet
    const { data: existingUser } = await supabase
      .from("users")
      .select("stellar_address, dfns_wallet_id, name, avatar_url")
      .eq("email", normalizedEmail)
      .single()

    let stellarAddress: string
    let dfnsWalletId: string | null = null
    let isNewUser = false

    if (existingUser?.stellar_address) {
      // Returning user
      stellarAddress = existingUser.stellar_address
      dfnsWalletId = existingUser.dfns_wallet_id ?? null
    } else {
      isNewUser = true

      if (isDfnsConfigured()) {
        // DFNS: create a managed Stellar wallet — user never touches keys
        const wallet = await callDependency(
          "provider",
          () => getOrCreateStellarWallet(userId),
          { timeoutMs: 10_000, maxConcurrency: 4 }
        )
        stellarAddress = wallet.stellarAddress
        dfnsWalletId = wallet.walletId
      } else {
        // Fallback: server-side keypair (testnet demo)
        const kp = Keypair.random()
        stellarAddress = kp.publicKey()

        // Fund on testnet via Friendbot
        await fetch(
          `https://friendbot.stellar.org?addr=${encodeURIComponent(stellarAddress)}`
        ).catch(() => null)
      }

      // Store in Supabase
      await supabase.from("users").upsert({
        email: normalizedEmail,
        stellar_address: stellarAddress,
        dfns_wallet_id: dfnsWalletId,
        auth_provider: dfnsWalletId ? "dfns" : "server_keypair",
      })
    }

    // Resolve roles (same logic as Freighter auth)
    const superAdmins = (process.env.SUPER_ADMIN_ADDRESSES ?? "").split(",")
    const isSuperAdmin = superAdmins.includes(stellarAddress)

    const { data: cooperativeAdmin } = await supabase
      .from("cooperative_members")
      .select("cooperative_id")
      .eq("stellar_address", stellarAddress)
      .eq("role", "admin")

    const adminCooperativeIds = (cooperativeAdmin ?? []).map((r: { cooperative_id: string }) => r.cooperative_id)

    const payload = {
      sub: stellarAddress,
      cooperative_ids: adminCooperativeIds,
      admin_cooperative_ids: adminCooperativeIds,
      is_super_admin: isSuperAdmin,
    }

    const token_jwt = await signJWT(payload)
    const response = NextResponse.json({
      ok: true,
      stellar_address: stellarAddress,
      is_new_user: isNewUser,
      auth_method: dfnsWalletId ? "dfns" : "server_keypair",
    })

    setSessionCookie(response, token_jwt)
    return response
  } catch (err) {
    console.error("Email verify error:", err)
    return NextResponse.json({ error: "Error interno" }, { status: 500 })
  }
}
