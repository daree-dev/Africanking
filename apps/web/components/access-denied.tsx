import Link from "next/link"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { ShieldAlert, ArrowLeft } from "lucide-react"

export interface AccessDeniedProps {
  title?: string
  description?: string
  action?: {
    label: string
    href: string
  }
}

/**
 * AccessDenied component for authenticated users without permission.
 * Shows a clear explanation and navigation options instead of a generic error.
 */
export function AccessDenied({
  title = "Access Denied",
  description = "You don't have permission to access this page.",
  action,
}: AccessDeniedProps) {
  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="flex flex-col items-center gap-4 text-center">
          <div className="w-12 h-12 rounded-full bg-destructive/10 flex items-center justify-center">
            <ShieldAlert className="w-6 h-6 text-destructive" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-2xl font-bold">{title}</h1>
            <p className="text-muted-foreground mt-2 text-sm">{description}</p>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <Link href="/dashboard" asChild>
            <Button variant="outline" className="w-full">
              <ArrowLeft className="w-4 h-4 mr-2" />
              Back to Dashboard
            </Button>
          </Link>
          {action && (
            <Link href={action.href} asChild>
              <Button className="w-full">{action.label}</Button>
            </Link>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
