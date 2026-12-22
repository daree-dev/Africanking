/**
 * Server-side route protection for authenticated and role-based access.
 * 
 * These helpers are used in Next.js Route Handlers and layouts to enforce
 * authorization before rendering protected content. Combined with client-side
 * guards, they ensure users never see misleading action controls or sensitive
 * data before server denial.
 */

import { NextResponse } from "next/server"
import type { Session } from "./middleware"
import { getSession } from "./session"

export interface RouteAccessResult {
  status: "authenticated" | "unauthenticated" | "forbidden"
  session: Session | null
  redirect?: string
}

/**
 * Check if the user is authenticated. Use in layout or page components
 * to protect routes for logged-in users.
 */
export async function checkAuthenticated(): Promise<RouteAccessResult> {
  const session = await getSession()
  if (!session) {
    return {
      status: "unauthenticated",
      session: null,
      redirect: "/",
    }
  }
  return {
    status: "authenticated",
    session,
  }
}

/**
 * Check if the user is a platform admin (super admin).
 * Returns "forbidden" if authenticated but lacks permission.
 */
export async function checkPlatformAdmin(): Promise<RouteAccessResult> {
  const session = await getSession()

  if (!session) {
    return {
      status: "unauthenticated",
      session: null,
      redirect: "/",
    }
  }

  if (!session.is_super_admin) {
    return {
      status: "forbidden",
      session,
    }
  }

  return {
    status: "authenticated",
    session,
  }
}

/**
 * Check if the user is an admin for at least one cooperative.
 * Returns "forbidden" if authenticated but has no admin roles.
 */
export async function checkCooperativeAdmin(): Promise<RouteAccessResult> {
  const session = await getSession()

  if (!session) {
    return {
      status: "unauthenticated",
      session: null,
      redirect: "/",
    }
  }

  if (!session.admin_cooperative_ids || session.admin_cooperative_ids.length === 0) {
    return {
      status: "forbidden",
      session,
    }
  }

  return {
    status: "authenticated",
    session,
  }
}

/**
 * Check if the user is a member of a specific cooperative (or admin).
 */
export async function checkCooperativeMember(cooperativeId: string): Promise<RouteAccessResult> {
  const session = await getSession()

  if (!session) {
    return {
      status: "unauthenticated",
      session: null,
      redirect: "/",
    }
  }

  const isMember = session.cooperative_ids?.includes(cooperativeId) ?? false
  const isAdmin = session.admin_cooperative_ids?.includes(cooperativeId) ?? false

  if (!isMember && !isAdmin) {
    return {
      status: "forbidden",
      session,
    }
  }

  return {
    status: "authenticated",
    session,
  }
}

/**
 * Check if the user is an admin for a specific cooperative.
 */
export async function checkCooperativeAdminAccess(cooperativeId: string): Promise<RouteAccessResult> {
  const session = await getSession()

  if (!session) {
    return {
      status: "unauthenticated",
      session: null,
      redirect: "/",
    }
  }

  if (!session.admin_cooperative_ids?.includes(cooperativeId)) {
    return {
      status: "forbidden",
      session,
    }
  }

  return {
    status: "authenticated",
    session,
  }
}
