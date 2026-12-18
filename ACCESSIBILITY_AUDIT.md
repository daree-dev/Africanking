# Accessibility Audit: Meter and Reading Modals

## Current State

### add-meter-modal.tsx
**Issues identified:**
1. ❌ Labels lack `htmlFor` attributes - inputs cannot be semantically associated with labels
2. ❌ No `aria-invalid` and `aria-describedby` for validation state
3. ❌ Error message not associated with inputs via ARIA attributes
4. ❌ Required fields marked with visual `*` only, no `aria-required`
5. ❌ No role or focus management for modal dialog
6. ❌ No initial focus trap or escape key handler
7. ❌ Helper text ("Dirección Stellar...") not associated via `aria-describedby`
8. ❌ No live region for error/success messages
9. ❌ Select dropdowns use native HTML which lacks Radix-based accessibility
10. ❌ Mobile layout not tested for accessibility

### submit-reading-modal.tsx
**Issues identified:**
1. ❌ Labels lack `htmlFor` attributes
2. ❌ No `aria-invalid` and `aria-describedby` for validation state
3. ❌ Error message not associated with inputs
4. ❌ Select dropdown missing Radix wrapper (uses native HTML)
5. ❌ No role or focus management for modal dialog
6. ❌ No initial focus trap or escape key handler
7. ❌ Date future validation error only shown in state, not announced
8. ❌ No live region announcements
9. ❌ Missing semantic structure for form validation

## Acceptance Criteria Mapping

### ✅ Criterion 1: Associate every input with a visible label and announce validation/status messages
- [ ] Add `htmlFor` to all labels pointing to input `id`
- [ ] Add `aria-invalid` and `aria-describedby` to inputs
- [ ] Use live region (role="status" or role="alert") for error/success messages
- [ ] Keep visual indicators (red text, icons) alongside ARIA

### ✅ Criterion 2: Preserve user input after recoverable errors and focus the first invalid field on submit
- [ ] Refactor form state management to preserve input on error
- [ ] Implement field-level validation with focus management
- [ ] Focus first invalid field on submit attempt

### ✅ Criterion 3: Ensure modal focus trapping, escape behavior, and mobile layouts meet accessibility requirements
- [ ] Add Dialog/AlertDialog primitive for focus trap
- [ ] Escape key closes modal
- [ ] Test on mobile viewport (< 640px)
- [ ] Ensure touch targets >= 44px

## Implementation Plan

1. **Migrate to Form component** (react-hook-form + Radix Dialog)
2. **Add field-level validation** with proper error handling
3. **Implement focus management** with initial focus and trap
4. **Add ARIA attributes** for all inputs and error regions
5. **Write accessibility tests** using jest/vitest + axe-core + testing-library
6. **Test keyboard navigation** (Tab, Shift+Tab, Enter, Escape)
7. **Test mobile viewport** (< 640px width)

## Tools Available
- Form component: ✅ react-hook-form + Radix UI
- Dialog primitive: ✅ Radix Dialog (need to import)
- Testing: ✅ vitest + @testing-library/react + axe-core
- Label component: ✅ Radix Label
- Select component: ✅ Radix Select (already available)
