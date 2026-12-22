# Versioned Member Participation Shares & Internal Credit Lifecycle

## Summary
- Defines effective-dated participation share versions (`shareBps`, `effectiveFromLedger`, `supersededAtLedger`) so historical settlement calculations remain reproducible.
- Specifies deterministic accounting for `grossGenerationKwh`, `selfConsumptionKwh`, and `netSurplusKwh = max(0, grossGenerationKwh - selfConsumptionKwh)`.
- Requires every meter reading to record `sourceType` (`smart_meter` | `manual_audit` | `estimated`) and `verificationStatus`.
- Replaces legacy external certificate buyer flows with internal cooperative member credit issuance and redemption.
