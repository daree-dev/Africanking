"use client"

import type React from "react"
import { createContext, useContext, useState, useEffect, useCallback, useRef } from "react"
import type { Horizon } from "@stellar/stellar-sdk"
import { storage, getLiveWalletInfo, connectWallet as stellarConnect, disconnectWallet as stellarDisconnect, fetchBalances, wallet, type MappedBalances } from "@be-energy/stellar"
import type { StellarWalletsKit } from "@creit.tech/stellar-wallets-kit"
import { APP_NETWORK, walletNetworkMismatch } from "@/lib/stellar-network"
import type { LiveWalletState } from "@/lib/wallet/contract-write"

interface UserProfile {
  name: string
  avatar: string | null
}

export type WalletDetectionEvent = 
  | { type: "account_changed"; previousAddress: string; newAddress: string }
  | { type: "network_changed"; previousNetwork: string | null; newNetwork: string | null }
  | { type: "wallet_disconnected" }

interface WalletContextType {
  isConnected: boolean
  address: string | null
  shortAddress: string | null
  userProfile: UserProfile | null
  balances: MappedBalances
  xlmBalance: string | null
  connectWallet: () => Promise<string | null>
  disconnectWallet: () => void
  setUserProfile: (profile: UserProfile) => void
  updateBalances: () => Promise<void>
  isFreighterInstalled: boolean
  isPending: boolean
  network: string | null
  /** Passphrase reported by the wallet, null if the wallet does not report it */
  networkPassphrase: string | null
  /** Non-null when the wallet reports a network different from the app's */
  networkMismatch: string | null
  /** Query the wallet extension directly (not cached state) */
  getLiveWalletState: () => Promise<LiveWalletState>
  kit: StellarWalletsKit | null
  signTransaction: ((...args: any[]) => any) | null
  /** Subscribe to wallet detection events (account/network changes) */
  onWalletEvent: (callback: (event: WalletDetectionEvent) => void) => () => void
}

const WalletContext = createContext<WalletContextType | undefined>(undefined)

const POLL_INTERVAL = 2000

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const [isConnected, setIsConnected] = useState(false)
  const [address, setAddress] = useState<string | null>(null)
  const [shortAddress, setShortAddress] = useState<string | null>(null)
  const [userProfile, setUserProfileState] = useState<UserProfile | null>(null)
  const [isFreighterInstalled, setIsFreighterInstalled] = useState(false)
  const [balances, setBalances] = useState<MappedBalances>({})
  const [isPending, setIsPending] = useState(true)
  const [network, setNetwork] = useState<string | null>(null)
  const [networkPassphrase, setNetworkPassphrase] = useState<string | null>(null)
  const walletRestored = useRef(false)
  const kit = typeof window !== "undefined" ? wallet() : null
  const walletEventListenersRef = useRef<Set<(event: WalletDetectionEvent) => void>>(new Set())

  const updateBalances = useCallback(async () => {
    if (!address) {
      setBalances({})
      return
    }

    const newBalances = await fetchBalances(address)
    setBalances(newBalances)
  }, [address])

  const xlmBalance = balances["xlm"]?.balance ?? null

  const nullify = () => {
    setAddress(null)
    setShortAddress(null)
    setIsConnected(false)
    setNetwork(null)
    setNetworkPassphrase(null)
    setBalances({})
    storage.setItem("walletId", "")
    storage.setItem("walletAddress", "")
    storage.setItem("walletNetwork", "")
    storage.setItem("networkPassphrase", "")
  }

  const updateCurrentWalletState = async () => {
    const walletId = storage.getItem("walletId")
    const walletAddr = storage.getItem("walletAddress")
    const walletNetwork = storage.getItem("walletNetwork")
    const walletPassphrase = storage.getItem("networkPassphrase")

    if (!walletId) {
      if (isConnected) nullify()
      walletRestored.current = false
      return
    }

    // Restore wallet state from localStorage — only once, using ref to avoid stale closure
    if (!walletRestored.current && walletAddr) {
      walletRestored.current = true
      kit?.setWallet(walletId)
      setAddress(walletAddr)
      setShortAddress(`${walletAddr.slice(0, 6)}...${walletAddr.slice(-4)}`)
      setIsConnected(true)
      setNetwork(walletNetwork || null)
      setNetworkPassphrase(walletPassphrase || null)
      return
    }

    // Poll the wallet for changes
    if (!walletId || !isConnected) return

    const liveState = await getLiveWalletInfo()

    // Detect account change
    if (walletAddr && liveState.address && walletAddr !== liveState.address) {
      const prevAddr = walletAddr
      storage.setItem("walletAddress", liveState.address)
      setAddress(liveState.address)
      setShortAddress(`${liveState.address.slice(0, 6)}...${liveState.address.slice(-4)}`)
      walletEventListenersRef.current.forEach((listener) => {
        listener({ type: "account_changed", previousAddress: prevAddr, newAddress: liveState.address })
      })
      // Update balances for new account
      const newBalances = await fetchBalances(liveState.address)
      setBalances(newBalances)
      return
    }

    // Detect network change
    const liveNetwork = liveState.network || null
    const livePassphrase = liveState.networkPassphrase || null
    if ((walletNetwork || null) !== liveNetwork || (walletPassphrase || null) !== livePassphrase) {
      const prevNetwork = walletNetwork || null
      storage.setItem("walletNetwork", liveNetwork || "")
      storage.setItem("networkPassphrase", livePassphrase || "")
      setNetwork(liveNetwork)
      setNetworkPassphrase(livePassphrase)
      walletEventListenersRef.current.forEach((listener) => {
        listener({ type: "network_changed", previousNetwork: prevNetwork, newNetwork: liveNetwork })
      })
    }
  }

  useEffect(() => {
    const checkFreighter = () => {
      const installed = typeof window !== "undefined" && "freighter" in window
      setIsFreighterInstalled(installed)
    }
    checkFreighter()

    const savedProfile = localStorage.getItem("userProfile")
    if (savedProfile) {
      try {
        setUserProfileState(JSON.parse(savedProfile))
      } catch (e) {
        console.error("Error loading saved profile:", e)
        localStorage.removeItem("userProfile")
      }
    }
  }, [])

  useEffect(() => {
    void updateBalances()
  }, [updateBalances])

  useEffect(() => {
    let timer: NodeJS.Timeout
    let isMounted = true

    const pollWalletState = async () => {
      if (!isMounted) return

      await updateCurrentWalletState()

      if (isMounted) {
        timer = setTimeout(() => void pollWalletState(), POLL_INTERVAL)
      }
    }

    const init = async () => {
      await updateCurrentWalletState()
      setIsPending(false)
      if (isMounted) {
        timer = setTimeout(() => void pollWalletState(), POLL_INTERVAL)
      }
    }

    void init()

    return () => {
      isMounted = false
      if (timer) clearTimeout(timer)
    }
  }, [])

  const connectWallet = async (): Promise<string | null> => {
    try {
      const result = await stellarConnect()
      if (result?.address) {
        walletRestored.current = true
        setAddress(result.address)
        setShortAddress(`${result.address.slice(0, 6)}...${result.address.slice(-4)}`)
        setIsConnected(true)
        setNetwork(result.network || null)
        setNetworkPassphrase(result.networkPassphrase || null)
        return result.address
      }
      return null
    } catch (error) {
      console.error("Error connecting wallet:", error)
      throw error
    }
  }

  const disconnectWallet = async () => {
    try {
      await stellarDisconnect()
      nullify()
    } catch (error) {
      console.error("Error disconnecting wallet:", error)
    }
  }

  const getLiveWalletState = useCallback(async (): Promise<LiveWalletState> => {
    if (typeof window === "undefined" || !storage.getItem("walletId")) {
      return { address: null, network: null, passphrase: null }
    }
    const live = await getLiveWalletInfo()
    // Keep context in sync with what the wallet actually reports.
    if (live.network) setNetwork(live.network)
    if (live.networkPassphrase) setNetworkPassphrase(live.networkPassphrase)
    return { address: live.address, network: live.network, passphrase: live.networkPassphrase }
  }, [])

  const networkMismatch =
    isConnected && (network || networkPassphrase)
      ? walletNetworkMismatch(APP_NETWORK, { network, passphrase: networkPassphrase })
      : null

  const setUserProfile = (profile: UserProfile) => {
    setUserProfileState(profile)
    localStorage.setItem("userProfile", JSON.stringify(profile))
  }

  const onWalletEvent = (callback: (event: WalletDetectionEvent) => void): (() => void) => {
    walletEventListenersRef.current.add(callback)
    return () => {
      walletEventListenersRef.current.delete(callback)
    }
  }

  return (
    <WalletContext.Provider
      value={{
        isConnected,
        address,
        shortAddress,
        userProfile,
        balances,
        xlmBalance,
        connectWallet,
        disconnectWallet,
        setUserProfile,
        updateBalances,
        isFreighterInstalled,
        isPending,
        network,
        networkPassphrase,
        networkMismatch,
        getLiveWalletState,
        kit,
        signTransaction: kit ? kit.signTransaction.bind(kit) : null,
        onWalletEvent,
      }}
    >
      {children}
    </WalletContext.Provider>
  )
}

export function useWallet() {
  const context = useContext(WalletContext)
  if (context === undefined) {
    throw new Error("useWallet must be used within a WalletProvider")
  }
  return context
}
