"use client"

import { useState, useEffect } from "react"
import { useI18n } from "@/lib/i18n-context"
import { useWallet } from "@/lib/wallet-context"
import { Button } from "@/components/ui/button"
import { X, Shield, Key, AlertCircle, ExternalLink } from "lucide-react"

interface WalletConfirmationModalProps {
  isOpen: boolean
  onClose: () => void
  onConfirm: () => Promise<void>
}

type ErrorType = "not_installed" | "rejected" | "generic"

export function WalletConfirmationModal({ isOpen, onClose, onConfirm }: WalletConfirmationModalProps) {
  const [isConnecting, setIsConnecting] = useState(false)
  const [error, setError] = useState<{ type: ErrorType; message: string } | null>(null)
  const { t } = useI18n()
  const { isFreighterInstalled } = useWallet()

  useEffect(() => {
    if (!isOpen) {
      setError(null)
      setIsConnecting(false)
    }
  }, [isOpen])

  const handleClose = () => {
    if (!isConnecting) {
      setError(null)
      onClose()
    }
  }

  const handleConfirm = async () => {
    if (error) {
      setError(null)
      return
    }

    if (!isFreighterInstalled) {
      setError({
        type: "not_installed",
        message: t("wallet.error.notInstalled"),
      })
      return
    }

    setIsConnecting(true)
    setError(null)
    try {
      await onConfirm()
      setIsConnecting(false)
      onClose()
    } catch (err) {
      setIsConnecting(false)
      const msg = err instanceof Error ? err.message : null

      if (msg?.includes("cancelled") || msg?.includes("rejected")) {
        setError({
          type: "rejected",
          message: t("wallet.error.rejected"),
        })
      } else if (msg?.includes("network")) {
        setError({
          type: "generic",
          message: t("wallet.error.networkMismatch"),
        })
      } else {
        setError({
          type: "generic",
          message: typeof msg === "string" ? msg : t("wallet.error.message"),
        })
      }
    }
  }

  if (!isOpen) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in">
      <div className="glass-card rounded-2xl p-6 md:p-8 w-full max-w-md shadow-2xl animate-scale-in">
        {/* Header */}
        <div className="flex items-start justify-between mb-6">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 bg-[#059669] rounded-full flex items-center justify-center">
              <Shield className="w-6 h-6 text-white" />
            </div>
            <div>
              <h2 className="text-2xl font-bold text-foreground">{t("wallet.title")}</h2>
              <p className="text-sm text-muted-foreground">{t("wallet.subtitle")}</p>
            </div>
          </div>
          <button
            onClick={handleClose}
            className="text-muted-foreground hover:text-foreground transition-colors"
            disabled={isConnecting}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Error State */}
        {error ? (
          <div className="space-y-4">
            <div className="border border-red-500/30 rounded-lg p-4 bg-red-500/10">
              <div className="flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-red-500 flex-shrink-0 mt-0.5" />
                <div className="text-sm text-red-500">
                  <p className="font-semibold mb-1">{t("wallet.error.title")}</p>
                  <p>{error.message}</p>
                </div>
              </div>
            </div>

            {/* Error-specific guidance */}
            {error.type === "not_installed" && (
              <div className="border border-blue-500/30 rounded-lg p-4 bg-blue-500/10">
                <p className="text-sm text-blue-600 mb-3">
                  {t("wallet.error.notInstalledGuide")}
                </p>
                <a
                  href="https://www.freighter.app/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-sm font-medium text-blue-600 hover:underline"
                >
                  {t("wallet.error.downloadFreighter")}
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            )}

            {error.type === "rejected" && (
              <div className="border border-amber-500/30 rounded-lg p-4 bg-amber-500/10">
                <p className="text-sm text-amber-700">
                  {t("wallet.error.rejectedGuide")}
                </p>
              </div>
            )}

            {error.type === "generic" && error.message.includes("network") && (
              <div className="border border-amber-500/30 rounded-lg p-4 bg-amber-500/10">
                <p className="text-sm text-amber-700">
                  {t("wallet.error.networkMismatchGuide")}
                </p>
              </div>
            )}

            <div className="flex gap-3">
              <Button variant="outline" onClick={handleClose} className="flex-1 bg-transparent">
                {t("wallet.cancel")}
              </Button>
              <Button
                onClick={handleConfirm}
                className="flex-1 gradient-primary text-white font-semibold hover:scale-105 transition-transform"
              >
                {t("wallet.retry")}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {/* Permissions */}
            <div className="space-y-4 mb-6">
              <div className="border border-border rounded-lg p-4 bg-background/50">
                <h3 className="font-semibold text-foreground mb-3 flex items-center gap-2">
                  <Key className="w-4 h-4 text-[#F2C230]" />
                  {t("wallet.permissions")}
                </h3>
                <ul className="space-y-2 text-sm text-muted-foreground">
                  <li className="flex items-start gap-2">
                    <span className="text-[#059669] mt-0.5">✓</span>
                    <span>{t("wallet.permission1")}</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="text-[#059669] mt-0.5">✓</span>
                    <span>{t("wallet.permission2")}</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="text-[#059669] mt-0.5">✓</span>
                    <span>{t("wallet.permission3")}</span>
                  </li>
                </ul>
              </div>

              <div className="border border-[#F2C230]/30 rounded-lg p-4 bg-[#F2C230]/5">
                <div className="flex items-start gap-3">
                  <Shield className="w-5 h-5 text-[#F2C230] flex-shrink-0 mt-0.5" />
                  <div className="text-sm text-foreground">
                    <p className="font-semibold mb-1">{t("wallet.security.title")}</p>
                    <p className="text-muted-foreground">{t("wallet.security.description")}</p>
                  </div>
                </div>
              </div>
            </div>

            {/* Actions */}
            <div className="flex gap-3">
              <Button variant="outline" onClick={handleClose} disabled={isConnecting} className="flex-1 bg-transparent">
                {t("wallet.cancel")}
              </Button>
              <Button
                onClick={handleConfirm}
                disabled={isConnecting}
                className="flex-1 gradient-primary text-white font-semibold hover:scale-105 transition-transform"
              >
                {isConnecting ? (
                  <span className="flex items-center gap-2">
                    <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                    {t("wallet.connecting")}
                  </span>
                ) : (
                  t("wallet.authorize")
                )}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
