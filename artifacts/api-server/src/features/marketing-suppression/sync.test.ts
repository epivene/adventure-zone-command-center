import { describe, it, expect, vi } from "vitest";
import { syncMarketingOptOuts } from "./sync";
import { MarketingSuppressionService } from "./service";
const account = { id: "account", email: "owner@example.org" };
function setup(state: any = {}) {
  const query = vi.fn(async (text: string) => ({
    rows: text.startsWith("SELECT * FROM marketing_opt_out_sync")
      ? [state]
      : [],
  }));
  const service = new MarketingSuppressionService({ query });
  service.observeThread = vi.fn(async () => {});
  service.flagDraft = vi.fn(async () => ({
    blocked: true,
    purpose: "marketing" as const,
    suppressions: [],
  }));
  const client: any = {
    listLabels: vi.fn(async () => [
      { name: "AZ - Marketing Opt-Outs", id: "label" },
    ]),
    listMessagePage: vi.fn(async () => ({
      messages: [{ id: "m", threadId: "t" }],
      nextPageToken: "next",
    })),
    getSyncThreadDetail: vi.fn(async () => ({ id: "t", messages: [] })),
    listGmailDrafts: vi.fn(async () => ({
      drafts: [{ id: "draft" }],
      nextPageToken: null,
    })),
    getGmailDraftRaw: vi.fn(async () => ({ raw: "mime" })),
  };
  return { service, client, query };
}
describe("Gmail opt-out sync lanes", () => {
  it("prioritizes the explicit Gmail label and preserves its cursor while yielding to request and draft lanes", async () => {
    const { service, client, query } = setup();
    await syncMarketingOptOuts(service, client, account);
    expect(client.listMessagePage).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'label:"AZ - Marketing Opt-Outs"',
        maxResults: 10,
      }),
    );
    expect(service.observeThread).toHaveBeenCalledWith(
      "account",
      "owner@example.org",
      { id: "t", messages: [] },
      "label",
    );
    expect(query.mock.calls.at(-1)?.[0]).toContain("label_cursor");
  });
  it("resumes historical request pages without starving existing drafts", async () => {
    const { service, client, query } = setup({
      stage: "requests",
      request_cursor: "old",
      request_started_at: "2026-12-01T00:00:00Z",
    });
    await syncMarketingOptOuts(service, client, account);
    expect(client.listMessagePage.mock.calls[0][0]).toMatchObject({
      pageToken: "old",
    });
    expect(query.mock.calls.at(-1)?.[0]).toContain("request_cursor");
  });
  it("flags existing Gmail drafts without calling update, delete or send", async () => {
    const { service, client } = setup({ stage: "drafts" });
    await syncMarketingOptOuts(service, client, account);
    expect(service.flagDraft).toHaveBeenCalledWith("account", "draft", "mime");
    expect(client.listMessagePage).not.toHaveBeenCalled();
  });
  it("treats a missing label as an empty completed lane, without changing Gmail", async () => {
    const { service, client } = setup();
    client.listLabels.mockResolvedValue([]);
    await syncMarketingOptOuts(service, client, account);
    expect(client.listMessagePage).not.toHaveBeenCalled();
  });
});
