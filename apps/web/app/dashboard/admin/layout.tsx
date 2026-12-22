import { checkPlatformAdmin } from "@/lib/auth/route-protection"
import { AccessDenied } from "@/components/access-denied"
import { redirect } from "next/navigation"

/**
 * Protected layout for platform admin routes.
 * Verifies authorization on the server before rendering any child content.
 */
export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const access = await checkPlatformAdmin()

  if (access.status === "unauthenticated") {
    redirect(access.redirect || "/")
  }

  if (access.status === "forbidden") {
    return (
      <AccessDenied
        title="Platform Admin Access Required"
        description="You don't have permission to access the platform administration dashboard. Contact your system administrator if you believe this is an error."
        action={{
          label: "Go to Dashboard",
          href: "/dashboard",
        }}
      />
    )
  }

  return <>{children}</>
}
