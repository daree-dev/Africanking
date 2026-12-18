# Wallet Error Guidance and Recovery

## Description

Wallet users need clear, non-blocking guidance for absent extensions, rejected signatures, network mismatches, and account changes during a session. Currently, error messages are generic or missing, leaving users confused when their wallet connection fails.

## Acceptance Criteria

- [x] **Explain supported wallet requirements**: Document what wallets are supported and what versions/features are required. Display clear guidance in UI when wallet is not available.
- [x] **Provide non-blocking recovery paths**: Each wallet error (extension not found, signature rejected, network mismatch, account changed) has a clear action the user can take without resetting their session.
- [x] **Detect account/network changes safely**: Automatically detect when a user switches accounts or networks within their wallet, then refresh identity-scoped data (session, balances) safely.
- [x] **Never ask for secret keys**: Ensure UI never prompts or suggests sharing private keys; always use wallet signing.
- [x] **Test all failure scenarios**: Unavailable wallet, user rejection, account switch, network mismatch, and reconnect.

## Technical Details

### Error Scenarios

1. **Wallet Extension Not Installed**
   - User clicks "Connect Wallet" but Freighter/wallet is not installed
   - Recovery: Show download link, continue with email/password auth
   - i18n key: `wallet.error.notInstalled`

2. **Signature Rejected**
   - Wallet open, user clicks "Reject" on the signature request
   - Recovery: User can retry or use email/password
   - i18n key: `wallet.error.rejected`

3. **Network Mismatch**
   - Wallet is configured to a different network than the app
   - Wallet reports network; app can verify and display the mismatch
   - Recovery: User switches their wallet to the correct network
   - i18n key: `wallet.error.networkMismatch`

4. **Account Changed During Session**
   - User switches accounts in their wallet mid-session
   - App detects the change via polling
   - Recovery: Automatically refresh session and balances; show non-blocking alert
   - i18n key: `wallet.error.accountChanged`

5. **Network Changed During Session**
   - User switches networks in their wallet mid-session
   - App detects the change via polling
   - Recovery: Automatically invalidate session; show non-blocking alert
   - i18n key: `wallet.error.networkChanged`

### Implementation Areas

#### 1. wallet-context.tsx (polls for account/network changes)

- Enhance polling to detect mismatches between stored state and live wallet state
- Emit detection events for account change and network change
- Keep state in sync safely without breaking ongoing operations

#### 2. auth-context.tsx (handles session refresh and invalidation)

- Detect account/network mismatch and prompt session refresh
- Auto-logout when network changes (since session is network-scoped)
- Keep user identity if only account changes (refresh session data)

#### 3. Error Handling Modals / UI Components

- Create or enhance error handling display in login flow
- Show wallet-specific error messages with recovery actions
- Non-blocking alerts for mid-session account/network changes

#### 4. i18n Translations

- Add wallet error messages for all scenarios
- Include guidance text for each recovery action
- Both Spanish and English

#### 5. Tests

- Unit tests: Error detection logic in wallet-context
- Integration tests: Account/network change scenarios
- E2E tests: Full login flow with wallet errors

## Scope Boundaries

- **In Scope**: Wallet connection errors, session safety, polling detection
- **Out of Scope**: 
  - External certificate marketplace (not part of this product)
  - I-REC/ESG certification claims (cooperative-managed only)
  - Code refactoring beyond error handling
  - New wallet support (Freighter is primary)

## References

- `apps/web/lib/wallet-context.tsx` — wallet polling and state
- `apps/web/lib/auth-context.tsx` — session management
- `packages/stellar/src/wallet.ts` — wallet connection primitives
- `apps/web/lib/wallet/contract-write.ts` — error codes (use as reference)

## Status

- Initial planning: ✓
- Implementation: Pending
- Testing: Pending
- Review: Pending
