import { describe, it, expect, vi, beforeEach } from "vitest"
import {
  checkAuthenticated,
  checkPlatformAdmin,
  checkCooperativeAdmin,
  checkCooperativeMember,
  checkCooperativeAdminAccess,
} from "@/lib/auth/route-protection"
import * as sessionModule from "@/lib/auth/session"
import type { Session } from "@/lib/auth/middleware"

// Mock the session module
vi.mock("@/lib/auth/session", () => ({
  getSession: vi.fn(),
}))

const mockSession: Session = {
  sub: "GTEST123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  cooperative_ids: ["coop-1", "coop-2"],
  admin_cooperative_ids: ["coop-1"],
  is_super_admin: false,
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 86400,
}

const mockSuperAdminSession: Session = {
  ...mockSession,
  is_super_admin: true,
}

describe("route-protection", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe("checkAuthenticated", () => {
    it("should return authenticated status when session exists", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(mockSession)

      const result = await checkAuthenticated()

      expect(result.status).toBe("authenticated")
      expect(result.session).toEqual(mockSession)
      expect(result.redirect).toBeUndefined()
    })

    it("should return unauthenticated status when no session", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(null)

      const result = await checkAuthenticated()

      expect(result.status).toBe("unauthenticated")
      expect(result.session).toBeNull()
      expect(result.redirect).toBe("/")
    })
  })

  describe("checkPlatformAdmin", () => {
    it("should return authenticated for super admin", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(mockSuperAdminSession)

      const result = await checkPlatformAdmin()

      expect(result.status).toBe("authenticated")
      expect(result.session).toEqual(mockSuperAdminSession)
    })

    it("should return forbidden for non-super-admin", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(mockSession)

      const result = await checkPlatformAdmin()

      expect(result.status).toBe("forbidden")
      expect(result.session).toEqual(mockSession)
    })

    it("should return unauthenticated when no session", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(null)

      const result = await checkPlatformAdmin()

      expect(result.status).toBe("unauthenticated")
      expect(result.redirect).toBe("/")
    })
  })

  describe("checkCooperativeAdmin", () => {
    it("should return authenticated when user is admin for cooperatives", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(mockSession)

      const result = await checkCooperativeAdmin()

      expect(result.status).toBe("authenticated")
      expect(result.session).toEqual(mockSession)
    })

    it("should return forbidden when user has no admin roles", async () => {
      const sessionWithoutAdmin: Session = {
        ...mockSession,
        admin_cooperative_ids: [],
      }
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(sessionWithoutAdmin)

      const result = await checkCooperativeAdmin()

      expect(result.status).toBe("forbidden")
      expect(result.session).toEqual(sessionWithoutAdmin)
    })

    it("should return unauthenticated when no session", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(null)

      const result = await checkCooperativeAdmin()

      expect(result.status).toBe("unauthenticated")
      expect(result.redirect).toBe("/")
    })
  })

  describe("checkCooperativeMember", () => {
    it("should return authenticated when user is member of cooperative", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(mockSession)

      const result = await checkCooperativeMember("coop-1")

      expect(result.status).toBe("authenticated")
    })

    it("should return authenticated when user is admin of cooperative", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(mockSession)

      const result = await checkCooperativeMember("coop-1")

      expect(result.status).toBe("authenticated")
    })

    it("should return forbidden when user is not member or admin", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(mockSession)

      const result = await checkCooperativeMember("coop-999")

      expect(result.status).toBe("forbidden")
      expect(result.session).toEqual(mockSession)
    })

    it("should return unauthenticated when no session", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(null)

      const result = await checkCooperativeMember("coop-1")

      expect(result.status).toBe("unauthenticated")
      expect(result.redirect).toBe("/")
    })
  })

  describe("checkCooperativeAdminAccess", () => {
    it("should return authenticated when user is admin of specific cooperative", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(mockSession)

      const result = await checkCooperativeAdminAccess("coop-1")

      expect(result.status).toBe("authenticated")
    })

    it("should return forbidden when user is not admin of specific cooperative", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(mockSession)

      const result = await checkCooperativeAdminAccess("coop-2")

      expect(result.status).toBe("forbidden")
      expect(result.session).toEqual(mockSession)
    })

    it("should return unauthenticated when no session", async () => {
      vi.mocked(sessionModule.getSession).mockResolvedValueOnce(null)

      const result = await checkCooperativeAdminAccess("coop-1")

      expect(result.status).toBe("unauthenticated")
      expect(result.redirect).toBe("/")
    })
  })
})
