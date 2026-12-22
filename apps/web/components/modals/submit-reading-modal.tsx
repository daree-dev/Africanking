"use client"

import { useRef, useEffect, useState } from "react"
import { toast } from "sonner"
import { useI18n } from "@/lib/i18n-context"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { BarChart3, AlertCircle, CheckCircle2 } from "lucide-react"

interface Meter {
  id: string
  device_type: string
  technology: string
  capacity_kw: number
}

interface SubmitReadingModalProps {
  isOpen: boolean
  onClose: () => void
  cooperativeId: string
  meters: Meter[]
  onSuccess: () => void
}

interface FieldErrors {
  meterId?: string
  kwhInjected?: string
  readingDate?: string
}

export function SubmitReadingModal({
  isOpen,
  onClose,
  cooperativeId,
  meters,
  onSuccess,
}: SubmitReadingModalProps) {
  const { t } = useI18n()
  const modalRef = useRef<HTMLDivElement>(null)
  const errorAlertRef = useRef<HTMLDivElement>(null)

  const [meterId, setMeterId] = useState("")
  const [kwhInjected, setKwhInjected] = useState("")
  const [readingDate, setReadingDate] = useState(
    new Date().toISOString().split("T")[0]
  )
  const [powerWatts, setPowerWatts] = useState("")
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [generalError, setGeneralError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  const resetForm = () => {
    setMeterId("")
    setKwhInjected("")
    setReadingDate(new Date().toISOString().split("T")[0])
    setPowerWatts("")
    setFieldErrors({})
    setGeneralError(null)
    setSuccess(false)
  }

  const handleClose = () => {
    if (!isSubmitting) {
      resetForm()
      onClose()
    }
  }

  // Handle Escape key
  useEffect(() => {
    if (!isOpen) return

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        handleClose()
      }
    }

    document.addEventListener("keydown", handleEscape)
    return () => document.removeEventListener("keydown", handleEscape)
  }, [isOpen, isSubmitting])

  // Focus trap
  useEffect(() => {
    if (!isOpen || !modalRef.current) return

    const focusableElements = modalRef.current.querySelectorAll(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    )
    const firstElement = focusableElements[0] as HTMLElement
    const lastElement = focusableElements[
      focusableElements.length - 1
    ] as HTMLElement

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return

      if (e.shiftKey) {
        if (document.activeElement === firstElement) {
          e.preventDefault()
          lastElement.focus()
        }
      } else {
        if (document.activeElement === lastElement) {
          e.preventDefault()
          firstElement.focus()
        }
      }
    }

    document.addEventListener("keydown", handleKeyDown)
    firstElement?.focus()

    return () => document.removeEventListener("keydown", handleKeyDown)
  }, [isOpen])

  const validateForm = (): boolean => {
    const errors: FieldErrors = {}
    const today = new Date().toISOString().split("T")[0]

    if (!meterId) {
      errors.meterId = t("submitReading.errors.meterRequired")
    }

    if (!kwhInjected || Number(kwhInjected) <= 0) {
      errors.kwhInjected = t("submitReading.errors.kwhRequired")
    }

    if (!readingDate) {
      errors.readingDate = t("submitReading.errors.dateRequired")
    } else if (readingDate > today) {
      errors.readingDate = t("submitReading.errors.futureDateNotAllowed")
    }

    setFieldErrors(errors)
    return Object.keys(errors).length === 0
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    if (!validateForm()) {
      // Focus error alert for screen readers
      errorAlertRef.current?.focus()
      return
    }

    setIsSubmitting(true)
    setGeneralError(null)

    try {
      const res = await fetch("/api/readings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          meter_id: meterId,
          cooperative_id: cooperativeId,
          kwh_injected: Number(kwhInjected),
          reading_date: readingDate,
          power_watts: powerWatts ? Number(powerWatts) : undefined,
        }),
      })

      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || "Failed to submit reading")
      }

      toast.success(t("submitReading.success"))
      setSuccess(true)
      onSuccess()
      setTimeout(handleClose, 1500)
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Error al enviar la lectura"
      setGeneralError(message)
      setFieldErrors({})
      errorAlertRef.current?.focus()
    } finally {
      setIsSubmitting(false)
    }
  }

  if (!isOpen) return null

  const hasErrors = Object.keys(fieldErrors).length > 0 || generalError

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in"
      role="presentation"
    >
      <div
        ref={modalRef}
        className="glass-card rounded-2xl p-6 md:p-8 w-full max-w-md shadow-2xl animate-scale-in max-h-[90vh] overflow-y-auto"
        role="dialog"
        aria-modal="true"
        aria-labelledby="submit-reading-title"
        aria-describedby={hasErrors ? "submit-reading-error" : undefined}
      >
        <div className="flex items-start justify-between mb-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-web3-purple/20 rounded-full flex items-center justify-center">
              <BarChart3
                className="w-5 h-5 text-web3-purple"
                aria-hidden="true"
              />
            </div>
            <h2
              id="submit-reading-title"
              className="text-xl font-bold text-foreground"
            >
              {t("submitReading.title")}
            </h2>
          </div>
          <button
            onClick={handleClose}
            className="text-muted-foreground hover:text-foreground transition-colors"
            disabled={isSubmitting}
            aria-label={t("wallet.cancel")}
          >
            <span className="sr-only">{t("wallet.cancel")}</span>
            <svg
              className="w-5 h-5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>

        {/* Error alert for screen readers */}
        {hasErrors && (
          <div
            ref={errorAlertRef}
            id="submit-reading-error"
            role="alert"
            className="mb-4 border border-red-500/30 rounded-lg p-3 bg-red-500/10"
            tabIndex={-1}
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-medium text-red-500">
                  {generalError ||
                    t("submitReading.errors.validationFailed")}
                </p>
                {Object.keys(fieldErrors).length > 0 && (
                  <ul className="text-xs text-red-500 mt-2 list-disc list-inside">
                    {Object.entries(fieldErrors).map(([field, error]) => (
                      <li key={field}>{error}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        )}

        {success && (
          <div className="mb-4 border border-energy-green/30 rounded-lg p-3 bg-energy-green/10 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-energy-green shrink-0" />
            <p className="text-sm text-energy-green">
              {t("submitReading.success")}
            </p>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4 mb-6">
          {/* Meter selection */}
          <div>
            <Label
              htmlFor="meter-select"
              className={fieldErrors.meterId ? "text-destructive" : ""}
            >
              {t("submitReading.meter")}
              <span className="text-red-500 ml-1">*</span>
            </Label>
            <Select value={meterId} onValueChange={setMeterId}>
              <SelectTrigger
                id="meter-select"
                aria-label={t("submitReading.meter")}
                aria-invalid={!!fieldErrors.meterId}
                aria-describedby={
                  fieldErrors.meterId ? "meter-select-error" : undefined
                }
              >
                <SelectValue placeholder="--" />
              </SelectTrigger>
              <SelectContent>
                {meters.length === 0 ? (
                  <div className="p-2 text-sm text-muted-foreground">
                    {t("submitReading.noMeters")}
                  </div>
                ) : (
                  meters.map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.device_type} · {m.technology} · {m.capacity_kw} kW
                    </SelectItem>
                  ))
                )}
              </SelectContent>
            </Select>
            {fieldErrors.meterId && (
              <p
                id="meter-select-error"
                className="text-xs text-destructive mt-1"
                role="alert"
              >
                {fieldErrors.meterId}
              </p>
            )}
          </div>

          {/* kWh injected */}
          <div>
            <Label
              htmlFor="kwh-input"
              className={fieldErrors.kwhInjected ? "text-destructive" : ""}
            >
              {t("submitReading.kwh")}
              <span className="text-red-500 ml-1">*</span>
            </Label>
            <Input
              id="kwh-input"
              type="number"
              min="0"
              step="0.01"
              max="999"
              value={kwhInjected}
              onChange={(e) => setKwhInjected(e.target.value)}
              aria-invalid={!!fieldErrors.kwhInjected}
              aria-describedby={
                fieldErrors.kwhInjected ? "kwh-input-error" : undefined
              }
            />
            {fieldErrors.kwhInjected && (
              <p
                id="kwh-input-error"
                className="text-xs text-destructive mt-1"
                role="alert"
              >
                {fieldErrors.kwhInjected}
              </p>
            )}
          </div>

          {/* Reading date */}
          <div>
            <Label
              htmlFor="reading-date"
              className={fieldErrors.readingDate ? "text-destructive" : ""}
            >
              {t("submitReading.date")}
              <span className="text-red-500 ml-1">*</span>
            </Label>
            <Input
              id="reading-date"
              type="date"
              value={readingDate}
              onChange={(e) => setReadingDate(e.target.value)}
              max={new Date().toISOString().split("T")[0]}
              aria-invalid={!!fieldErrors.readingDate}
              aria-describedby={
                fieldErrors.readingDate
                  ? "reading-date-error"
                  : "reading-date-hint"
              }
            />
            {fieldErrors.readingDate && (
              <p
                id="reading-date-error"
                className="text-xs text-destructive mt-1"
                role="alert"
              >
                {fieldErrors.readingDate}
              </p>
            )}
            {!fieldErrors.readingDate && (
              <p id="reading-date-hint" className="text-xs text-muted-foreground mt-1">
                {t("submitReading.dateHint")}
              </p>
            )}
          </div>
        </form>

        {/* Action buttons */}
        <div className="flex gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={handleClose}
            disabled={isSubmitting}
            className="flex-1 bg-transparent"
          >
            {t("wallet.cancel")}
          </Button>
          <Button
            type="button"
            onClick={handleSubmit}
            disabled={isSubmitting}
            className="flex-1 gradient-primary text-white font-semibold"
          >
            {isSubmitting ? (
              <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              t("submitReading.submit")
            )}
          </Button>
        </div>
      </div>
    </div>
  )
}
