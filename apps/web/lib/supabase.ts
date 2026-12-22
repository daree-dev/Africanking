import { createClient, SupabaseClient } from "@supabase/supabase-js"

const isServer = typeof window === "undefined"

function assertServerOnly(context: string) {
  if (!isServer) {
    throw new Error(
      `${context} requires the Supabase service-role key and must only be called from server-only code. ` +
        "Use the anon/authenticated browser client for client-side access."
    )
  }
}

let _supabase: SupabaseClient | undefined

export function getSupabase() {
  assertServerOnly("getSupabase()")
  if (!_supabase) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !key) {
      throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY")
    }
    _supabase = createClient(url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    })
  }
  return _supabase
}

export const supabase = new Proxy({} as SupabaseClient, {
  get(_, prop) {
    return (getSupabase() as Record<string | symbol, unknown>)[prop]
  },
})

let _browserSupabase: SupabaseClient | undefined

export function getBrowserSupabase() {
  if (!_browserSupabase) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    if (!url || !key) {
      throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY")
    }
    _browserSupabase = createClient(url, key)
  }
  return _browserSupabase
}

export const browserSupabase = new Proxy({} as SupabaseClient, {
  get(_, prop) {
    return (getBrowserSupabase() as Record<string | symbol, unknown>)[prop]
  },
})