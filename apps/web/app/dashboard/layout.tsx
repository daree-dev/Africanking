import { checkAuthenticated } from "@/lib/auth/route-protection"
import { redirect } from "next/navigation"

/**
 * Protected layout for all dashboard routes.
 * Ensures that session is resolved on the server before rendering any child content,
 * preventing race conditions and ensuring users cannot see misleading content.
 */
export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const access = await checkAuthenticated()

  if (access.status === "unauthenticated") {
    redirect(access.redirect || "/")
  }

  return <>{children}</>
}
