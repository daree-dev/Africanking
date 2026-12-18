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
import { Gauge, AlertCircle, CheckCircle2 } from "lucide-react"

interface AddMeterModalProps {
  isOpen: boolean
  onClose: () => void
  cooperativeId: string
  onSuccess: () => void
}

interface FieldErrors {
  memberAddress?: string
  deviceType?: string
  capacityKw?: string
  serialNumber?: string
}

export function AddMeterModal({
  isOpen,
  onClose,
  cooperativeId,
  onSuccess,
}: AddMeterModalProps) {
  const { t } = useI18n()
  const modalRef = useRef<HTMLDivElement>(null)
  const firstInvalidFieldRef = useRef<HTMLInputElement | null>(null)
  const errorAlertRef = useRef<HTMLDivElement>(null)

  const [memberAddress, setMemberAddress] = useState("")
  const [deviceType, setDeviceType] = useState("smart_meter")
  const [technology, setTechnology] = useState("solar")
  const [capacityKw, setCapacityKw] = useState("")
  const [manufacturer, setManufacturer] = useState("")
  const [model, setModel] = useState("")
  const [serialNumber, setSerialNumber] = useState("")
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [generalError, setGeneralError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  const resetForm = () => {
    setMemberAddress("")
    setDeviceType("smart_meter")
    setTechnology("solar")
    setCapacityKw("")
    setManufacturer("")
    setModel("")
    setSerialNumber("")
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
    const lastElement = focusableElements[focusableElements.length - 1] as HTMLElement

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

    if (!memberAddress.trim()) {
      errors.memberAddress = t("addMeter.errors.memberAddressRequired")
    } else if (!/^G[A-Z0-9]{55}$/.test(memberAddress.trim())) {
      errors.memberAddress = t("addMeter.errors.memberAddressInvalid")
    }

    if (!deviceType) {
      errors.deviceType = t("addMeter.errors.deviceTypeRequired")
    }

    if (!capacityKw || Number(capacityKw) <= 0) {
      errors.capacityKw = t("addMeter.errors.capacityRequired")
    }

    if (!serialNumber.trim()) {
      errors.serialNumber = t("addMeter.errors.serialRequired")
    }

    setFieldErrors(errors)

    return Object.keys(errors).length === 0
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    if (!validateForm()) {
      // Focus first invalid field
      if (!memberAddress.trim() || !/^G[A-Z0-9]{55}$/.test(memberAddress.trim())) {
        firstInvalidFieldRef.current?.focus()
      }
      // Announce error to screen readers
      errorAlertRef.current?.focus()
      return
    }

    setIsSubmitting(true)
    setGeneralError(null)

    try {
      const res = await fetch("/api/meters", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cooperative_id: cooperativeId,
          member_stellar_address: memberAddress.trim(),
          device_type: deviceType,
          technology,
          capacity_kw: Number(capacityKw),
          manufacturer: manufacturer || undefined,
          model: model || undefined,
          serial_number: serialNumber || undefined,
        }),
      })

      if (!res.ok) {
        const data = await res.json()
        const errorMessages: Record<string, string> = {
          "Validation failed":
            "Dirección de wallet inválida. Revisá que esté bien escrita.",
        }
        throw new Error(
          errorMessages[data.error] || data.error || "Error al agregar el medidor"
        )
      }

      toast.success(t("addMeter.success"))
      setSuccess(true)
      onSuccess()
      setTimeout(handleClose, 1500)
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Error al agregar el medidor"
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
        aria-labelledby="add-meter-title"
        aria-describedby={hasErrors ? "add-meter-error" : undefined}
      >
        <div className="flex items-start justify-between mb-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-primary/20 rounded-full flex items-center justify-center">
              <Gauge className="w-5 h-5 text-primary" aria-hidden="true" />
            </div>
            <h2
              id="add-meter-title"
              className="text-xl font-bold text-foreground"
            >
              {t("addMeter.title")}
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
            id="add-meter-error"
            role="alert"
            className="mb-4 border border-red-500/30 rounded-lg p-3 bg-red-500/10"
            tabIndex={-1}
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-medium text-red-500">
                  {generalError ||
                    t("addMeter.errors.validationFailed")}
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
            <p className="text-sm text-energy-green">{t("addMeter.success")}</p>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4 mb-6">
          {/* Member Address */}
          <div>
            <Label
              htmlFor="member-address"
              className={fieldErrors.memberAddress ? "text-destructive" : ""}
            >
              {t("addMeter.memberAddress")}
            </Label>
            <Input
              ref={firstInvalidFieldRef}
              id="member-address"
              value={memberAddress}
              onChange={(e) => setMemberAddress(e.target.value)}
              placeholder="G..."
              className="font-mono text-xs"
              aria-invalid={!!fieldErrors.memberAddress}
              aria-describedby={
                fieldErrors.memberAddress
                  ? "member-address-error"
                  : "member-address-hint"
              }
            />
            {fieldErrors.memberAddress && (
              <p
                id="member-address-error"
                className="text-xs text-destructive mt-1"
                role="alert"
              >
                {fieldErrors.memberAddress}
              </p>
            )}
            {!fieldErrors.memberAddress && (
              <p id="member-address-hint" className="text-xs text-muted-foreground mt-1">
                Dirección Stellar del miembro (empieza con G, 56 caracteres)
              </p>
            )}
          </div>

          {/* Device Type and Technology */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label
                htmlFor="device-type"
                className={fieldErrors.deviceType ? "text-destructive" : ""}
              >
                {t("addMeter.deviceType")}
                <span className="text-red-500 ml-1">*</span>
              </Label>
              <Select value={deviceType} onValueChange={setDeviceType}>
                <SelectTrigger
                  id="device-type"
                  aria-label={t("addMeter.deviceType")}
                  aria-invalid={!!fieldErrors.deviceType}
                  aria-describedby={
                    fieldErrors.deviceType ? "device-type-error" : undefined
                  }
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="inverter">
                    {t("addMeter.deviceTypes.inverter")}
                  </SelectItem>
                  <SelectItem value="bidirectional_meter">
                    {t("addMeter.deviceTypes.bidirectional_meter")}
                  </SelectItem>
                  <SelectItem value="smart_meter">
                    {t("addMeter.deviceTypes.smart_meter")}
                  </SelectItem>
                </SelectContent>
              </Select>
              {fieldErrors.deviceType && (
                <p
                  id="device-type-error"
                  className="text-xs text-destructive mt-1"
                  role="alert"
                >
                  {fieldErrors.deviceType}
                </p>
              )}
            </div>

            <div>
              <Label htmlFor="technology">{t("addMeter.technology")}</Label>
              <Select value={technology} onValueChange={setTechnology}>
                <SelectTrigger
                  id="technology"
                  aria-label={t("addMeter.technology")}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="solar">Solar</SelectItem>
                  <SelectItem value="wind">Wind</SelectItem>
                  <SelectItem value="hydro">Hydro</SelectItem>
                  <SelectItem value="biomass">Biomass</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Capacity */}
          <div>
            <Label
              htmlFor="capacity"
              className={fieldErrors.capacityKw ? "text-destructive" : ""}
            >
              {t("addMeter.capacity")}
              <span className="text-red-500 ml-1">*</span>
            </Label>
            <Input
              id="capacity"
              type="number"
              min="0"
              step="0.1"
              value={capacityKw}
              onChange={(e) => setCapacityKw(e.target.value)}
              aria-invalid={!!fieldErrors.capacityKw}
              aria-describedby={fieldErrors.capacityKw ? "capacity-error" : undefined}
            />
            {fieldErrors.capacityKw && (
              <p
                id="capacity-error"
                className="text-xs text-destructive mt-1"
                role="alert"
              >
                {fieldErrors.capacityKw}
              </p>
            )}
          </div>

          {/* Manufacturer and Model */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="manufacturer">{t("addMeter.manufacturer")}</Label>
              <Input
                id="manufacturer"
                value={manufacturer}
                onChange={(e) => setManufacturer(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="model">{t("addMeter.model")}</Label>
              <Input
                id="model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
            </div>
          </div>

          {/* Serial Number */}
          <div>
            <Label
              htmlFor="serial-number"
              className={fieldErrors.serialNumber ? "text-destructive" : ""}
            >
              {t("addMeter.serial")}
              <span className="text-red-500 ml-1">*</span>
            </Label>
            <Input
              id="serial-number"
              value={serialNumber}
              onChange={(e) => setSerialNumber(e.target.value)}
              aria-invalid={!!fieldErrors.serialNumber}
              aria-describedby={fieldErrors.serialNumber ? "serial-number-error" : undefined}
            />
            {fieldErrors.serialNumber && (
              <p
                id="serial-number-error"
                className="text-xs text-destructive mt-1"
                role="alert"
              >
                {fieldErrors.serialNumber}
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
              t("addMeter.submit")
            )}
          </Button>
        </div>
      </div>
    </div>
  )
}
