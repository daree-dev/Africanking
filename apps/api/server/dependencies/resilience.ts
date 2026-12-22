export type DependencyName = "supabase" | "stellar-rpc" | "mail" | "provider"
export type DependencyState = "closed" | "open" | "half-open"

export interface DependencyStatus {
  name: DependencyName
  state: DependencyState
  consecutiveFailures: number
  openedAt: number | null
  nextRetryAt: number | null
  inFlight: number
}

export interface DependencyCallOptions {
  idempotent?: boolean
  maxAttempts?: number
  timeoutMs?: number
  maxConcurrency?: number
  failureThreshold?: number
  resetTimeoutMs?: number
  baseDelayMs?: number
  maxDelayMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export class DependencyError extends Error {
  readonly retryable: boolean

  constructor(
    readonly dependency: DependencyName,
    readonly kind: "timeout" | "rate_limited" | "server_error" | "client_error" | "transient" | "network" | "unknown",
    message: string,
    readonly status?: number,
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = "DependencyError"
    this.retryable =
      kind === "timeout" ||
      kind === "transient" ||
      kind === "rate_limited" ||
      kind === "server_error" ||
      kind === "network"
  }
}

export class DependencyDegradedError extends Error {
  constructor(
    readonly dependency: DependencyName,
    readonly state: DependencyState,
    readonly retryAfterMs: number | null,
  ) {
    super(`Dependency "${dependency}" is degraded (${state})`)
    this.name = "DependencyDegradedError"
  }
}

interface Breaker {
  state: DependencyState
  failures: number
  openedAt: number | null
  resetTimeoutMs: number
  inFlight: number
  probeActive: boolean
}

const breakers = new Map<DependencyName, Breaker>()

function breakerFor(name: DependencyName): Breaker {
  let breaker = breakers.get(name)
  if (!breaker) {
    breaker = { state: "closed", failures: 0, openedAt: null, resetTimeoutMs: 30_000, inFlight: 0, probeActive: false }
    breakers.set(name, breaker)
  }
  return breaker
}

function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined
  const value = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } }
  const status = value.status ?? value.statusCode ?? value.response?.status
  return typeof status === "number" && Number.isFinite(status) ? status : undefined
}

export function classifyDependencyError(name: DependencyName, error: unknown): DependencyError {
  if (error instanceof DependencyError) return error

  const status = statusOf(error)
  if (status === 408) return new DependencyError(name, "timeout", "Dependency request timed out", status, error)
  if (status === 425) return new DependencyError(name, "transient", "Dependency returned a transient response", status, error)
  if (status === 429) return new DependencyError(name, "rate_limited", "Dependency rate limited", status, error)
  if (status !== undefined && status >= 500 && status <= 599) {
    return new DependencyError(name, "server_error", `Dependency returned ${status}`, status, error)
  }
  if (status !== undefined && status >= 400 && status <= 499) {
    return new DependencyError(name, "client_error", `Dependency returned ${status}`, status, error)
  }

  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return new DependencyError(name, "timeout", "Dependency request timed out", undefined, error)
  }

  if (error && typeof error === "object") {
    const value = error as { code?: unknown; cause?: { code?: unknown } }
    const code = value.code ?? value.cause?.code
    if (
      typeof code === "string" &&
      /^(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|UND_ERR_)/.test(code)
    ) {
      return new DependencyError(name, "network", "Dependency network request failed", undefined, error)
    }
      if (error instanceof Error && /socket hang up|fetch failed|network error/i.test(error.message)) {
        return new DependencyError(name, "network", "Dependency network request failed", undefined, error)
      }
  }

  const message = error instanceof Error ? error.message : String(error)
  return new DependencyError(name, "unknown", `Dependency failed: ${message}`, undefined, error)
}

function retryable(error: DependencyError): boolean {
  return (
    error.kind === "timeout" ||
    error.kind === "transient" ||
    error.kind === "network" ||
    error.kind === "rate_limited" ||
    error.kind === "server_error"
  )
}

function backoff(attempt: number, base: number, cap: number): number {
  return Math.floor(Math.random() * Math.min(cap, base * 2 ** (attempt - 1)))
}

export function getDependencyStatus(name: DependencyName): DependencyStatus {
  const breaker = breakerFor(name)
  return {
    name,
    state: breaker.state,
    consecutiveFailures: breaker.failures,
    openedAt: breaker.openedAt,
    nextRetryAt:
      breaker.state === "open" && breaker.openedAt !== null
        ? breaker.openedAt + breaker.resetTimeoutMs
        : null,
    inFlight: breaker.inFlight,
  }
}

export function getAllDependencyStatuses(): DependencyStatus[] {
  return [...breakers.keys()].map(getDependencyStatus)
}

export function resetDependencyState(name?: DependencyName): void {
  if (name) breakers.delete(name)
  else breakers.clear()
}

export async function callDependency<T>(
  name: DependencyName,
  operation: (signal: AbortSignal) => Promise<T>,
  options: DependencyCallOptions = {},
): Promise<T> {
  const {
    idempotent = false,
    maxAttempts = 3,
    timeoutMs = 5_000,
    maxConcurrency = 8,
    failureThreshold = 5,
    resetTimeoutMs = 30_000,
    baseDelayMs = 200,
    maxDelayMs = 2_000,
    now = Date.now,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options
  const breaker = breakerFor(name)
  breaker.resetTimeoutMs = resetTimeoutMs
  let probing = false

  if (breaker.state === "open") {
    const elapsed = breaker.openedAt === null ? 0 : now() - breaker.openedAt
    if (elapsed < resetTimeoutMs) throw new DependencyDegradedError(name, "open", resetTimeoutMs - elapsed)
    breaker.state = "half-open"
    breaker.probeActive = false
  }
  if (breaker.state === "half-open") {
    if (breaker.probeActive) throw new DependencyDegradedError(name, "half-open", null)
    breaker.probeActive = true
    probing = true
  }

  const attempts = idempotent ? Math.max(1, maxAttempts) : 1
  let lastError: DependencyError | undefined
  let failed = false

  try {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (breaker.inFlight >= maxConcurrency) {
        throw new DependencyDegradedError(name, breaker.state, null)
      }

      breaker.inFlight += 1
      const controller = new AbortController()
      let timeoutId: ReturnType<typeof setTimeout> | undefined
      const work = Promise.resolve().then(() => operation(controller.signal))
      const timeout = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          controller.abort()
          const error = new Error(`Dependency request timed out after ${timeoutMs}ms`)
          error.name = "TimeoutError"
          reject(error)
        }, timeoutMs)
      })

      try {
        const result = await Promise.race([work, timeout])
        breaker.inFlight -= 1
        breaker.failures = 0
        breaker.state = "closed"
        breaker.openedAt = null
        breaker.probeActive = false
        failed = false
        return result
      } catch (error) {
        const classified = classifyDependencyError(name, error)
        lastError = classified
        failed = true
        if (classified.kind === "timeout") {
          void work.then(
            () => { breaker.inFlight -= 1 },
            () => { breaker.inFlight -= 1 },
          )
        } else {
          breaker.inFlight -= 1
        }

        if (!retryable(classified) || attempt === attempts) break
        await sleep(backoff(attempt, baseDelayMs, maxDelayMs))
      } finally {
        if (timeoutId) clearTimeout(timeoutId)
      }
    }
  } catch (error) {
    if (error instanceof DependencyDegradedError) throw error
    lastError = classifyDependencyError(name, error)
    failed = true
  } finally {
    if (failed) {
      breaker.failures += 1
      if (probing || breaker.failures >= failureThreshold) {
        breaker.state = "open"
        breaker.openedAt = now()
      }
    }
    if (probing && breaker.state !== "open") breaker.probeActive = false
  }

  throw lastError ?? new DependencyError(name, "unknown", "Dependency failed")
}

class HttpResponseError extends Error {
  constructor(readonly response: Response) {
    super(`Dependency returned ${response.status}`)
    this.name = "HttpResponseError"
  }

  get status(): number {
    return this.response.status
  }
}

/** Adds timeout, bounded retries for safe reads, and breaker/concurrency limits to fetch. */
export function createResilientFetch(
  name: DependencyName,
  baseFetch: typeof fetch = globalThis.fetch.bind(globalThis),
  callOptions: Pick<DependencyCallOptions, "timeoutMs" | "baseDelayMs" | "maxDelayMs" | "sleep"> = {},
): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const idempotent = ["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase())
    try {
      return await callDependency(
        name,
        async (signal) => {
          const combinedSignal = AbortSignal.any([request.signal, signal])
          const response = await baseFetch(new Request(request.clone(), { signal: combinedSignal }))
          if (response.status === 429 || response.status >= 500) throw new HttpResponseError(response.clone())
          return response
        },
        {
          ...callOptions,
          idempotent,
          maxAttempts: idempotent ? 3 : 1,
          timeoutMs: callOptions.timeoutMs ?? 5_000,
        },
      )
    } catch (error) {
      if (error instanceof HttpResponseError) return error.response
      if (error instanceof DependencyError && error.cause instanceof HttpResponseError) {
        return error.cause.response
      }
      throw error
    }
  }
}
