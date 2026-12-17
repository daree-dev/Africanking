import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  callDependency,
  createResilientFetch,
  DependencyDegradedError,
  getDependencyStatus,
  resetDependencyState,
} from "@/server/dependencies/resilience"

describe("API dependency resilience", () => {
  beforeEach(() => {
    resetDependencyState()
    vi.useRealTimers()
  })

  it("aborts timed-out work and retries an idempotent read", async () => {
    vi.useFakeTimers()
    const operation = vi.fn((signal: AbortSignal) => {
      if (operation.mock.calls.length > 1) return Promise.resolve("recovered")
      return new Promise<string>((_, reject) => {
        signal.addEventListener("abort", () => {
          const error = new Error("aborted")
          error.name = "AbortError"
          reject(error)
        })
      })
    })

    const result = callDependency("stellar-rpc", operation, {
      idempotent: true,
      maxAttempts: 2,
      timeoutMs: 50,
      sleep: async () => {},
    })
    await vi.advanceTimersByTimeAsync(50)

    await expect(result).resolves.toBe("recovered")
    expect(operation).toHaveBeenCalledTimes(2)
    expect(getDependencyStatus("stellar-rpc")).toMatchObject({ state: "closed", consecutiveFailures: 0 })
  })

  it.each([429, 503])("retries idempotent fetch after HTTP %s and recovers", async (status) => {
    const baseFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("temporary", { status }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }))
    const resilientFetch = createResilientFetch("supabase", baseFetch, { sleep: async () => {} })

    const response = await resilientFetch("https://supabase.example.test/rest/v1/cooperatives")

    expect(response.status).toBe(200)
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(getDependencyStatus("supabase")).toMatchObject({ state: "closed", consecutiveFailures: 0 })
  })

  it("does not retry a non-idempotent request after HTTP 5xx", async () => {
    const baseFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response("unavailable", { status: 503 }))
    const resilientFetch = createResilientFetch("mail", baseFetch, { sleep: async () => {} })

    const response = await resilientFetch("https://supabase.example.test/auth/v1/otp", { method: "POST" })

    expect(response.status).toBe(503)
    expect(baseFetch).toHaveBeenCalledTimes(1)
  })

  it("opens on repeated failures, rejects while open, and recovers through one probe", async () => {
    let now = 1_000
    const failure = () => Promise.reject(Object.assign(new Error("unavailable"), { status: 503 }))
    const options = { idempotent: true, maxAttempts: 1, failureThreshold: 2, resetTimeoutMs: 100, now: () => now }

    await expect(callDependency("provider", failure, options)).rejects.toMatchObject({ status: 503 })
    await expect(callDependency("provider", failure, options)).rejects.toMatchObject({ status: 503 })
    expect(getDependencyStatus("provider").state).toBe("open")
    await expect(callDependency("provider", async () => "blocked", options)).rejects.toBeInstanceOf(
      DependencyDegradedError,
    )

    now += 100
    await expect(callDependency("provider", async () => "healthy", options)).resolves.toBe("healthy")
    expect(getDependencyStatus("provider")).toMatchObject({ state: "closed", consecutiveFailures: 0 })
  })
})
