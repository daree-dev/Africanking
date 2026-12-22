import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { createResilientFetch } from "./dependencies/resilience"

let client: SupabaseClient | null = null

export function getSupabase(): SupabaseClient {
  if (client) return client

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error("Missing Supabase service-role configuration")

  client = createClient(url, key, {
    global: { fetch: createResilientFetch("supabase") },
  })
  return client
}

export const supabase = new Proxy({} as SupabaseClient, {
  get(_, property) {
    return Reflect.get(getSupabase(), property)
  },
})
