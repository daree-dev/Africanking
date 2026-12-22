import { checkCooperativeAdmin } from "@/lib/auth/route-protection"
import { AccessDenied } from "@/components/access-denied"
import { redirect } from "next/navigation"

/**
 * Protected layout for cooperative admin routes.
 * Verifies that the user is an admin for at least one cooperative
 * before rendering any child content.
 */
export default async function CooperativeAdminLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const access = await checkCooperativeAdmin()

  if (access.status === "unauthenticated") {
    redirect(access.redirect || "/")
  }

  if (access.status === "forbidden") {
    return (
      <AccessDenied
        title="Cooperative Admin Access Required"
        description="You don't have permission to access cooperative administration. You need to be an admin of at least one cooperative to access this area."
        action={{
          label: "Go to Dashboard",
          href: "/dashboard",
        }}
      />
    )
  }

  return <>{children}</>
}
