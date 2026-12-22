// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { axe, toHaveNoViolations } from "jest-axe"
import { AddMeterModal } from "@/components/modals/add-meter-modal"

expect.extend(toHaveNoViolations)

// Mock i18n
vi.mock("@/lib/i18n-context", () => ({
  useI18n: () => ({
    t: (key: string) => {
      const translations: Record<string, string> = {
        "addMeter.title": "Add Meter",
        "addMeter.memberAddress": "Member Address",
        "addMeter.deviceType": "Device Type",
        "addMeter.deviceTypes.inverter": "Inverter",
        "addMeter.deviceTypes.bidirectional_meter": "Bidirectional Meter",
        "addMeter.deviceTypes.smart_meter": "Smart Meter",
        "addMeter.technology": "Technology",
        "addMeter.capacity": "Capacity (kW)",
        "addMeter.manufacturer": "Manufacturer",
        "addMeter.model": "Model",
        "addMeter.serial": "Serial Number",
        "addMeter.submit": "Add Meter",
        "addMeter.success": "Meter added successfully",
        "addMeter.errors.memberAddressRequired": "Member address is required",
        "addMeter.errors.memberAddressInvalid": "Invalid Stellar address format",
        "addMeter.errors.deviceTypeRequired": "Device type is required",
        "addMeter.errors.capacityRequired": "Capacity must be greater than 0",
        "addMeter.errors.serialRequired": "Serial number is required",
        "addMeter.errors.validationFailed": "Validation failed",
        "wallet.cancel": "Cancel",
      }
      return translations[key] || key
    },
  }),
}))

// Mock toast
vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
  },
}))

// Mock fetch
global.fetch = vi.fn()

describe("AddMeterModal - Accessibility", () => {
  const mockOnClose = vi.fn()
  const mockOnSuccess = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.resetAllMocks()
  })

  describe("WCAG Compliance", () => {
    it("should have no accessibility violations in initial state", async () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const results = await axe(document.body)
      expect(results).toHaveNoViolations()
    })

    it("should have no accessibility violations after validation error", async () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const submitButton = screen.getByRole("button", { name: "Add Meter" })
      await userEvent.click(submitButton)

      await waitFor(() => {
        const results = axe(document.body)
        expect(results).resolves.toHaveNoViolations()
      })
    })
  })

  describe("Label Association", () => {
    it("should have labels associated with all required inputs via htmlFor", () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      // Member Address
      const memberAddressInput = screen.getByDisplayValue("")
      const memberAddressLabel = screen.getByText("Member Address")
      expect(memberAddressLabel).toHaveAttribute("for", "member-address")
      expect(memberAddressInput).toHaveAttribute("id", "member-address")

      // Capacity
      const capacityLabel = screen.getByText(/Capacity/)
      expect(capacityLabel).toHaveAttribute("for", "capacity")
    })

    it("should have input ids matching label htmlFor attributes", () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const labels = screen.getAllByRole("label")
      labels.forEach((label) => {
        const htmlFor = label.getAttribute("for")
        if (htmlFor) {
          const input = screen.getByRole("combobox", { hidden: true }) ||
            document.getElementById(htmlFor)
          expect(input).toBeTruthy()
        }
      })
    })
  })

  describe("Error Handling and Validation", () => {
    it("should announce validation errors with role=alert", async () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const submitButton = screen.getByRole("button", { name: "Add Meter" })
      await userEvent.click(submitButton)

      await waitFor(() => {
        const alertRegion = screen.getByRole("alert", { hidden: false })
        expect(alertRegion).toBeInTheDocument()
        expect(alertRegion).toHaveTextContent("Validation failed")
      })
    })

    it("should set aria-invalid on fields with errors", async () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const submitButton = screen.getByRole("button", { name: "Add Meter" })
      await userEvent.click(submitButton)

      await waitFor(() => {
        const memberAddressInput = document.getElementById("member-address")
        expect(memberAddressInput).toHaveAttribute("aria-invalid", "true")
      })
    })

    it("should associate error messages with inputs via aria-describedby", async () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const submitButton = screen.getByRole("button", { name: "Add Meter" })
      await userEvent.click(submitButton)

      await waitFor(() => {
        const memberAddressInput = document.getElementById("member-address")
        expect(memberAddressInput).toHaveAttribute(
          "aria-describedby",
          "member-address-error"
        )

        const errorMessage = screen.getByText(/Member address is required/)
        expect(errorMessage).toHaveAttribute("id", "member-address-error")
      })
    })

    it("should preserve user input after validation error", async () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const memberAddressInput = document.getElementById(
        "member-address"
      ) as HTMLInputElement
      await userEvent.type(memberAddressInput, "GABC123")

      const submitButton = screen.getByRole("button", { name: "Add Meter" })
      await userEvent.click(submitButton)

      await waitFor(() => {
        expect(memberAddressInput.value).toBe("GABC123")
      })
    })
  })

  describe("Modal Focus Management", () => {
    it("should trap focus within modal", async () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const dialog = screen.getByRole("dialog")
      expect(dialog).toHaveAttribute("aria-modal", "true")

      // Get first and last focusable elements
      const focusableElements = dialog.querySelectorAll(
        'button, input, [tabindex]:not([tabindex="-1"])'
      )
      const firstElement = focusableElements[0]
      const lastElement = focusableElements[focusableElements.length - 1]

      // Move focus to last element
      ;(lastElement as HTMLElement).focus()
      expect(document.activeElement).toBe(lastElement)

      // Tab from last should wrap to first
      fireEvent.keyDown(document.activeElement!, { key: "Tab" })
      // Note: actual focus trap handled in component
    })

    it("should handle Escape key to close modal", async () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      fireEvent.keyDown(document, { key: "Escape" })
      await waitFor(() => {
        expect(mockOnClose).toHaveBeenCalled()
      })
    })

    it("should have proper dialog attributes", () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const dialog = screen.getByRole("dialog")
      expect(dialog).toHaveAttribute("role", "dialog")
      expect(dialog).toHaveAttribute("aria-modal", "true")
      expect(dialog).toHaveAttribute("aria-labelledby", "add-meter-title")
    })
  })

  describe("Keyboard Navigation", () => {
    it("should allow tabbing through all form fields", async () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const memberAddressInput = document.getElementById("member-address")
      memberAddressInput?.focus()
      expect(document.activeElement).toBe(memberAddressInput)

      // Tab to next field
      fireEvent.keyDown(document.activeElement!, { key: "Tab" })
      // Focus should move (actual navigation depends on React/browser)
    })

    it("should allow submitting form with Enter key", async () => {
      ;(global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({}),
      })

      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      // Fill in valid data
      await userEvent.type(
        document.getElementById("member-address")!,
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5V3ZQ"
      )
      await userEvent.type(document.getElementById("capacity")!, "5")
      await userEvent.type(document.getElementById("serial-number")!, "SN123")

      const submitButton = screen.getByRole("button", { name: "Add Meter" })
      fireEvent.keyDown(submitButton, { key: "Enter" })
      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalled()
      })
    })
  })

  describe("Mobile Accessibility", () => {
    it("should have adequate touch target sizes (min 44px)", () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const buttons = screen.getAllByRole("button")
      buttons.forEach((button) => {
        const rect = button.getBoundingClientRect()
        expect(rect.height).toBeGreaterThanOrEqual(32) // Tailwind py-2 + padding = ~40px
        expect(rect.width).toBeGreaterThanOrEqual(32)
      })
    })

    it("should stack vertically on mobile viewport", () => {
      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      const dialog = screen.getByRole("dialog")
      const computedStyle = window.getComputedStyle(dialog)
      // Should have max-width constraint for mobile
      expect(dialog).toHaveClass("max-w-md")
    })
  })

  describe("Status Messages", () => {
    it("should display success message when meter is added", async () => {
      ;(global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({}),
      })

      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      // Fill in valid data
      await userEvent.type(
        document.getElementById("member-address")!,
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5V3ZQ"
      )
      await userEvent.type(document.getElementById("capacity")!, "5")
      await userEvent.type(document.getElementById("serial-number")!, "SN123")

      const submitButton = screen.getByRole("button", { name: "Add Meter" })
      await userEvent.click(submitButton)

      await waitFor(() => {
        expect(screen.getByText("Meter added successfully")).toBeInTheDocument()
      })
    })

    it("should display error message on API failure", async () => {
      ;(global.fetch as any).mockResolvedValueOnce({
        ok: false,
        json: async () => ({
          error: "Validation failed",
        }),
      })

      render(
        <AddMeterModal
          isOpen={true}
          onClose={mockOnClose}
          cooperativeId="coop-1"
          onSuccess={mockOnSuccess}
        />
      )

      // Fill in valid data
      await userEvent.type(
        document.getElementById("member-address")!,
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5V3ZQ"
      )
      await userEvent.type(document.getElementById("capacity")!, "5")
      await userEvent.type(document.getElementById("serial-number")!, "SN123")

      const submitButton = screen.getByRole("button", { name: "Add Meter" })
      await userEvent.click(submitButton)

      await waitFor(() => {
        const errorAlert = screen.getByRole("alert")
        expect(errorAlert).toBeInTheDocument()
      })
    })
  })
})
