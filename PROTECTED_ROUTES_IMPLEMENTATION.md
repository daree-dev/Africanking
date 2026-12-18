# Protected Routes Implementation (Issue #79)

## Overview

This implementation aligns protected page rendering with API authorization, ensuring users never see misleading action controls or sensitive data before server denial. The solution combines server-side route protection with explicit access denied feedback for authenticated users without permission.

## Acceptance Criteria Satisfaction

### ✅ Resolve session and cooperative role before rendering protected route content

**How it works:**
- All protected routes now have server-side layout files that resolve the session before any rendering occurs
- Routes use `checkAuthenticated()`, `checkPlatformAdmin()`, and `checkCooperativeAdmin()` helpers from `/lib/auth/route-protection.ts`
- Session is fetched server-side via `getSession()` from cookies (not client-side state)
- No race conditions: Next.js awaits these async layout functions before rendering children

**Implementation:**
- `/app/dashboard/layout.tsx` — requires authentication for any dashboard page
- `/app/dashboard/admin/layout.tsx` — requires platform admin role
- `/app/dashboard/cooperative/layout.tsx` — requires cooperative admin role
- Route protection helpers in `/lib/auth/route-protection.ts`

### ✅ Redirect unauthenticated users safely and show an explicit forbidden state for authenticated users without access

**Unauthenticated users:**
- Automatically redirected to home (`/`) via Next.js `redirect()` function
- Redirection happens server-side before any page content renders
- No race condition window

**Authenticated users without access:**
- Rendered the `AccessDenied` component (new)
- Component displays clear explanation of why access was denied
- Provides navigation options (Back to Dashboard, or action-specific button)
- Shows the `ShieldAlert` icon to indicate a permission issue
- Example text: "You don't have permission to access the platform administration dashboard"

**Implementation:**
- `AccessDenied` component in `/components/access-denied.tsx`
- Layouts check authorization status and render accordingly
- Different messages for platform admin vs. cooperative admin roles

### ✅ Recheck authorization on the server for data requests; do not treat client guards as security controls

**Data request authorization:**
- API endpoints already enforce authorization via server-side middleware
- Examples: `requireAuth()`, `requireAdmin()`, `requireSuperAdmin()` in `/lib/auth/middleware.ts`
- Route-level protection (this change) is **in addition to** API authorization, not a replacement

**Client guards are supplementary only:**
- Dashboard page still has client-side checks (early return if not authenticated)
- These serve as UX improvements only, not security controls
- Server will always validate access on:
  - Each page load (layout checks)
  - Each API request (route handler middleware)
  - Session verification happens both times independently

**Example flow:**
1. User tries to access `/dashboard/admin`
2. Server-side layout checks `checkPlatformAdmin()`
3. If not super admin → renders `AccessDenied` component
4. If user somehow bypasses and makes API call → API route handler checks authorization again
5. API returns 403 Forbidden if authorization fails

## Implementation Details

### New Files

#### 1. `/lib/auth/route-protection.ts`
Route protection helpers for server-side authorization checks.

**Functions:**
- `checkAuthenticated()` — verify user is logged in
- `checkPlatformAdmin()` — verify user is a super admin
- `checkCooperativeAdmin()` — verify user is an admin for ≥1 cooperative
- `checkCooperativeMember(cooperativeId)` — verify user is member or admin of specific cooperative
- `checkCooperativeAdminAccess(cooperativeId)` — verify user is admin of specific cooperative

Each returns:
```typescript
{
  status: "authenticated" | "unauthenticated" | "forbidden"
  session: Session | null
  redirect?: string
}
```

#### 2. `/components/access-denied.tsx`
React component for showing access denied state to authenticated users without permission.

**Props:**
- `title` — heading (default: "Access Denied")
- `description` — explanation (default: generic permission message)
- `action` — optional button linking to alternative (e.g., "Go to Dashboard")

**Features:**
- Consistent styling with dashboard design
- ShieldAlert icon to indicate permission issue
- Navigation options to prevent user being stuck
- Accessible: semantic HTML, aria-hidden on icons

#### 3. `/app/dashboard/layout.tsx`
Protected layout for all dashboard routes. Ensures user is authenticated before rendering any dashboard content.

**Authorization check:**
```typescript
const access = await checkAuthenticated()
// Redirects to "/" if not authenticated
// Renders all children if authenticated
```

#### 4. `/app/dashboard/admin/layout.tsx`
Protected layout for platform admin routes. Requires `is_super_admin` role.

**Authorization check:**
```typescript
const access = await checkPlatformAdmin()
// Redirects to "/" if not authenticated
// Renders AccessDenied if authenticated but not super admin
// Renders all children if super admin
```

#### 5. `/app/dashboard/cooperative/layout.tsx`
Protected layout for cooperative admin routes. Requires at least one admin role in `admin_cooperative_ids`.

**Authorization check:**
```typescript
const access = await checkCooperativeAdmin()
// Redirects to "/" if not authenticated
// Renders AccessDenied if authenticated but no admin roles
// Renders all children if admin for ≥1 cooperative
```

#### 6. `/__tests__/lib/route-protection.test.ts`
Comprehensive unit tests for route protection helpers. Tests all scenarios:
- Authenticated access (various roles)
- Unauthenticated redirects
- Forbidden access for authenticated users
- Edge cases (missing arrays, null session, etc.)

### Modified Files

None. All changes are additive, preserving existing functionality:
- Auth context remains unchanged
- Dashboard pages still have client-side checks (now supplementary to server-side)
- API authorization middleware unchanged
- Session management unchanged

## Testing Scenarios

### 1. Unauthenticated user accessing protected route
```
Scenario: User not logged in tries to access /dashboard/admin
Expected: Redirected to / (home page)
Verified: ✅ Server-side layout redirect via Next.js redirect()
```

### 2. Expired session
```
Scenario: User session cookie expired, tries to load page
Expected: Session resolve fails → redirects to /
Verified: ✅ getSession() returns null, layout redirects
```

### 3. Wrong role (cooperative member tries admin routes)
```
Scenario: User is coop member but not admin, accesses /dashboard/cooperative
Expected: Renders AccessDenied component with clear message
Verified: ✅ checkCooperativeAdmin() returns forbidden status, layout renders AccessDenied
```

### 4. Cross-cooperative navigation
```
Scenario: Admin of coop-1 tries to access coop-2 details (via API)
Expected: API returns 403 Forbidden (server-side re-check)
Verified: ✅ Existing API middleware (requireAdmin) validates on every request
```

### 5. Session resolution completes before rendering
```
Scenario: User loads /dashboard/admin while session resolves
Expected: No race condition, content doesn't render until session is known
Verified: ✅ Next.js awaits async layout before rendering children
```

### 6. API data requests re-check authorization
```
Scenario: User client-side code tries to call /api/certificates
Expected: If not authorized, API returns 401/403 regardless of page access
Verified: ✅ Existing API middleware independent of route protection
```

## Security Properties

### What this protects against:
1. **Race conditions** — users seeing content while session resolves
2. **Misleading UI** — showing admin controls to non-admins briefly
3. **Information disclosure** — rendering sensitive data before access check
4. **User confusion** — explicit forbidden state instead of blank page

### What this does NOT protect against:
- **Network tampering** — HTTPS + session cookies (already in place)
- **XSS attacks** — CSP + input validation (not scope of route protection)
- **CSRF attacks** — CSRF token middleware (already in place)
- **API access control** — API middleware validates authorization (unchanged)

### Defense in depth:
```
Route protection (this change)
    ↓
Layout-level authorization check (server-side)
    ↓
Client doesn't render anything until check completes
    ↓
If access denied → explicit error message
    ↓
If access granted → children render
    ↓
Data fetches trigger API authorization (independent check)
```

## Migration & Deployment

### No breaking changes:
- Existing pages continue to work
- Client-side checks in dashboard page are supplementary
- API authorization unchanged
- Session management unchanged

### Rollout:
1. Deploy new files (route-protection.ts, access-denied.tsx, layouts)
2. Protected routes will start enforcing server-side checks
3. Unauthenticated users redirected gracefully
4. Cooperative admins see clear access denied message if accessing wrong scope

### Backwards compatibility:
- Pages without layouts continue to work as before
- Auth context still provides session for client-side features
- No changes to API contracts or session format

## Code Examples

### Using route protection in a new route

```typescript
// app/features/special/layout.tsx
import { checkPlatformAdmin } from "@/lib/auth/route-protection"
import { AccessDenied } from "@/components/access-denied"
import { redirect } from "next/navigation"

export default async function SpecialLayout({ children }) {
  const access = await checkPlatformAdmin()

  if (access.status === "unauthenticated") {
    redirect(access.redirect || "/")
  }

  if (access.status === "forbidden") {
    return (
      <AccessDenied
        title="Special Feature Access Required"
        description="Only platform admins can access this feature."
        action={{ label: "Go Home", href: "/" }}
      />
    )
  }

  return <>{children}</>
}
```

### Cooperative-specific route

```typescript
// app/cooperatives/[id]/admin/layout.tsx
import { checkCooperativeAdminAccess } from "@/lib/auth/route-protection"
import { AccessDenied } from "@/components/access-denied"
import { redirect } from "next/navigation"

export default async function CooperativeAdminLayout({ 
  params,
  children 
}) {
  const { id } = await params
  const access = await checkCooperativeAdminAccess(id)

  if (access.status === "unauthenticated") {
    redirect("/")
  }

  if (access.status === "forbidden") {
    return (
      <AccessDenied
        title="Cooperative Admin Access Required"
        description={`You are not an administrator for this cooperative.`}
        action={{ label: "My Cooperatives", href: "/dashboard/cooperative" }}
      />
    )
  }

  return <>{children}</>
}
```

## References

- **Session management:** `/lib/auth/session.ts`, `/lib/auth/jwt.ts`
- **API authorization:** `/lib/auth/middleware.ts`
- **Admin role model:** `/lib/navigation/admin-routes.ts`
- **Dashboard protection:** `/app/dashboard/layout.tsx`, `/app/dashboard/admin/layout.tsx`
- **Issue:** Tracking issue #79 (resolved)
