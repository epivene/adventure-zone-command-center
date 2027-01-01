import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MarketingOptOutBadge } from "./marketing-opt-out-badge";
import { apiGet } from "@/lib/auth-token";
vi.mock("@/lib/auth-token", () => ({ apiGet: vi.fn() }));
afterEach(() => vi.clearAllMocks());
it("shows a prominent address opt-out without presenting all contacts as suppressed", async () => {
  vi.mocked(apiGet).mockResolvedValue({
    suppressions: [
      { scope: "address", normalized_email: "shared@example.org" },
    ],
  });
  render(<MarketingOptOutBadge profileId="profile" />);
  expect(await screen.findByText("MARKETING OPT-OUT")).toBeInTheDocument();
  expect(screen.getByText(/shared@example.org/)).toBeInTheDocument();
  expect(screen.getByText(/Contracts, invoices/)).toBeInTheDocument();
});
it("shows explicit organization scope", async () => {
  vi.mocked(apiGet).mockResolvedValue({
    suppressions: [{ scope: "organization" }],
  });
  render(<MarketingOptOutBadge profileId="profile" />);
  expect(
    await screen.findByText(
      "Organization-wide promotional outreach is blocked.",
    ),
  ).toBeInTheDocument();
});
it("reports an unavailable check without implying marketing is allowed", async () => {
  vi.mocked(apiGet).mockRejectedValue(new Error("Offline"));
  render(<MarketingOptOutBadge contactId="contact" />);
  expect(
    await screen.findByText(/preference check unavailable/),
  ).toBeInTheDocument();
});
