"use client"

import { AlertCircle, Check, X } from "lucide-react"
import { useI18n } from "@/lib/i18n-context"
import { useAuth } from "@/lib/auth-context"
import { useState, useEffect } from "react"

export function WalletChangeAlert() {
  const { t } = useI18n()
  const { walletAlert, dismissWalletAlert } = useAuth()
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (!walletAlert) {
      setVisible(false)
      return
    }
    setVisible(true)
    const timer = setTimeout(() => {
      dismissWalletAlert()
      setVisible(false)
    }, 8000)
    return () => clearTimeout(timer)
  }, [walletAlert, dismissWalletAlert])

  if (!walletAlert || !visible) return null

  const isAccountChange = walletAlert.type === "account_changed"
  const title = isAccountChange
    ? t("wallet.error.accountChanged")
    : t("wallet.error.networkChanged")

  const description = isAccountChange
    ? `${walletAlert.previousValue?.slice(0, 6)}...${walletAlert.previousValue?.slice(-4)} → ${walletAlert.newValue?.slice(0, 6)}...${walletAlert.newValue?.slice(-4)}`
    : `${walletAlert.previousValue} → ${walletAlert.newValue}`

  return (
    <div className="fixed bottom-4 right-4 z-40 max-w-sm animate-in slide-in-from-bottom-5">
      <div className="bg-background border border-border rounded-lg shadow-lg p-4">
        <div className="flex items-start gap-3">
          <div className="pt-0.5">
            {isAccountChange ? (
              <Check className="w-5 h-5 text-blue-600" />
            ) : (
              <AlertCircle className="w-5 h-5 text-amber-600" />
            )}
          </div>
          <div className="flex-1">
            <h3 className="font-semibold text-foreground mb-1">{title}</h3>
            <p className="text-sm text-muted-foreground mb-2">{description}</p>
            {!isAccountChange && (
              <p className="text-xs text-muted-foreground">
                {t("wallet.error.networkMismatchGuide")}
              </p>
            )}
            {isAccountChange && (
              <p className="text-xs text-muted-foreground">
                Tu sesión se ha actualizado con la nueva cuenta
              </p>
            )}
          </div>
          <button
            onClick={() => {
              dismissWalletAlert()
              setVisible(false)
            }}
            className="text-muted-foreground hover:text-foreground transition-colors flex-shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  )
}
