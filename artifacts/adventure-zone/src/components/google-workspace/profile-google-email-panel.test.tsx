import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  getGoogleProfileEmails: vi.fn(),
  getGoogleProfileEmailThread: vi.fn(),
  copyGoogleProfileThreadFiles: vi.fn(),
  getGoogleProfileFiles: vi.fn(),
  openGoogleProfileFile: vi.fn(),
  replyToGoogleProfileEmail: vi.fn(),
}));

vi.mock("@/features/google-workspace/google-workspace-client", () => client);

import { ProfileGoogleEmailPanel, ProfileGoogleConversationCard } from "./profile-google-email-panel";

const storedFile = {
  id: "file-1",
  organizationId: "org-1",
  threadId: "thread-1",
  messageId: "m1",
  attachmentId: "a1",
  filename: "application.pdf",
  mimeType: "application/pdf",
  sizeBytes: 1200,
  contentSha256: "abc",
  storageObjectKey: "google-workspace/attachments/ab/abc",
  availability: "available" as const,
  lastErrorCode: null,
  createdAt: "2026-08-24T18:00:00.000Z",
};

function conversation(threadId: string, year: number) {
  return {
    threadId,
    subject: `${year} Twin Falls County Fair ${threadId}`,
    from: "Adventure Zone <theadventurezone12@gmail.com>",
    to: "fair@tfcfair.com",
    date: `${year}-08-25`,
    internalDateMs: Date.UTC(year, 7, 25, 18, 0, 0),
    hasAttachments: false,
    contactId: null,
    evidenceCodes: ["exact_contact_email"],
    originalGmailUrl: `https://mail.google.com/mail/u/0/#all/${threadId}`,
  };
}

beforeEach(() => {
  client.getGoogleProfileEmails.mockResolvedValue({
    validationSampleOnly: false,
    historicalBackfillIncluded: true,
    conversations: [
      {
        threadId: "thread-1",
        subject: "County Fair follow up",
        from: "fair@example.org",
        to: "zone@example.com",
        date: "Mon, 24 Aug 2026 10:00:00 -0600",
        internalDateMs: Date.UTC(2026, 7, 24, 16, 0, 0),
        hasAttachments: true,
        contactId: "contact-1",
        evidenceCodes: ["exact_contact_email", "contact_active_organization"],
        originalGmailUrl: "https://mail.google.com/mail/u/0/#all/thread-1",
      },
    ],
  });
  client.getGoogleProfileEmailThread.mockResolvedValue({
    id: "thread-1",
    conversationId: "conversation-1",
    savedCopy: true,
    archiveState: "complete",
    sourceState: "synced",
    subject: "County Fair follow up",
    originalGmailUrl: "https://mail.google.com/mail/u/0/#all/thread-1",
    messages: [
      {
        id: "m1",
        internalDateMs: Date.UTC(2026, 7, 24, 16, 0, 0),
        from: "fair@example.org",
        to: "zone@example.com",
        cc: "",
        subject: "County Fair follow up",
        date: "Mon, 24 Aug 2026 10:00:00 -0600",
        direction: "incoming",
        bodyText: "We would like to book you again.",
        attachments: [
          {
            attachmentId: "a1",
            filename: "application.pdf",
            mimeType: "application/pdf",
            sizeBytes: 1200,
            messageId: "m1",
          },
        ],
      },
    ],
  });
  client.replyToGoogleProfileEmail.mockResolvedValue({
    id: "thread-new",
    conversationId: "conversation-1",
    savedCopy: true,
    archiveState: "complete",
    sourceState: "synced",
    subject: "County Fair follow up",
    originalGmailUrl: "https://mail.google.com/mail/u/0/#all/thread-new",
    messages: [{
      id: "message-new",
      internalDateMs: Date.UTC(2026, 7, 24, 17, 0, 0),
      from: "zone@example.com",
      to: "fair@example.org",
      cc: "",
      subject: "Re: County Fair follow up",
      date: "",
      direction: "outgoing",
      bodyText: "We are available.",
      attachments: [],
    }],
  });
  client.getGoogleProfileFiles.mockResolvedValue({ files: [] });
  client.copyGoogleProfileThreadFiles.mockResolvedValue({ files: [storedFile] });
  client.openGoogleProfileFile.mockResolvedValue({
    url: "https://signed.example/application.pdf",
    expiresInSeconds: 900,
  });
  vi.spyOn(window, "open").mockImplementation(() => null);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ProfileGoogleEmailPanel", () => {
  it("offers Google reconnection instead of an empty mailbox when authorization expired", async () => {
    client.getGoogleProfileEmails.mockRejectedValueOnce(
      new Error("GOOGLE_WORKSPACE_REAUTHORIZATION_REQUIRED"),
    );

    render(<ProfileGoogleEmailPanel organizationId="org-1" />);

    expect(
      await screen.findByRole("link", { name: "Reconnect Google account" }),
    ).toHaveAttribute("href", "/settings/google-workspace");
    expect(screen.getByText(/Company Gmail needs to be reconnected/i)).toBeInTheDocument();
    expect(screen.queryByText(`${new Date().getUTCFullYear()} emails (0)`)).not.toBeInTheDocument();
  });

  it("gives matched historical Gmail conversations separate Emails and Files views", async () => {
    render(<ProfileGoogleEmailPanel organizationId="org-1" />);

    expect(await screen.findByRole("heading", { name: "Google history" })).toBeInTheDocument();
    expect(screen.getByText(/saved in the app automatically/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Emails" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Files" })).toBeInTheDocument();
    expect(await screen.findByText("County Fair follow up")).toBeInTheDocument();
  });

  it("shows current-year conversations separately from earlier Gmail history", async () => {
    const currentYear = new Date().getUTCFullYear();
    const current = [1, 2, 3, 4].map((n) => conversation(`current-${n}`, currentYear));
    const earlier = [1, 2, 3, 4, 5].map((n) => conversation(`history-${n}`, currentYear - n));
    client.getGoogleProfileEmails.mockResolvedValue({
      validationSampleOnly: false,
      historicalBackfillIncluded: true,
      liveGmail: true,
      unavailableThreadCount: 0,
      conversations: [...current, ...earlier],
    });

    render(<ProfileGoogleEmailPanel organizationId="org-1" />);

    expect(await screen.findByText(`${currentYear} emails (4)`)).toBeInTheDocument();
    expect(screen.getByText("Earlier Gmail history (5)")).toBeInTheDocument();
    expect(screen.getByText(`${currentYear} Twin Falls County Fair current-4`)).toBeInTheDocument();
  });

  it("opens the complete readable thread and lets attachments be saved to Files", async () => {
    render(<ProfileGoogleEmailPanel organizationId="org-1" />);

    fireEvent.click(await screen.findByRole("button", { name: /County Fair follow up/i }));

    await waitFor(() =>
      expect(client.getGoogleProfileEmailThread).toHaveBeenCalledWith(
        "org-1",
        "thread-1",
      ),
    );
    expect(await screen.findByText("We would like to book you again.")).toBeInTheDocument();
    expect(screen.getByText("application.pdf")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save attachments to Files" }));
    await waitFor(() =>
      expect(client.copyGoogleProfileThreadFiles).toHaveBeenCalledWith(
        "org-1",
        "thread-1",
      ),
    );
  });

  it("shows a deleted Gmail thread as saved and sends a reply from the app", async () => {
    client.getGoogleProfileEmailThread.mockResolvedValueOnce({
      id: "thread-1",
      conversationId: "conversation-1",
      savedCopy: true,
      archiveState: "complete",
      sourceState: "saved_copy_gmail_missing",
      subject: "County Fair follow up",
      originalGmailUrl: "https://mail.google.com/mail/u/0/#all/thread-1",
      messages: [{
        id: "m1",
        internalDateMs: 1,
        from: "fair@example.org",
        to: "zone@example.com",
        cc: "",
        subject: "County Fair follow up",
        date: "",
        direction: "incoming",
        bodyText: "Saved body",
        attachments: [],
      }],
    });
    render(<ProfileGoogleEmailPanel organizationId="org-1" />);

    fireEvent.click(await screen.findByRole("button", { name: /County Fair follow up/i }));
    expect(
      await screen.findByText("Saved in app; no longer in Gmail"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Open in Gmail")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Reply from the app"), {
      target: { value: "We are available." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send reply" }));

    await waitFor(() =>
      expect(client.replyToGoogleProfileEmail).toHaveBeenCalledWith(
        "org-1",
        "conversation-1",
        "We are available.",
        "marketing",
      ),
    );
    expect(screen.getByLabelText("Reply from the app")).toHaveValue("");
  });

  it("lists durable profile files and opens them through a signed URL", async () => {
    client.getGoogleProfileFiles.mockResolvedValue({ files: [storedFile] });
    render(<ProfileGoogleEmailPanel organizationId="org-1" />);

    fireEvent.click(await screen.findByRole("button", { name: "Files" }));
    expect(await screen.findByText("application.pdf")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open file" }));

    await waitFor(() =>
      expect(client.openGoogleProfileFile).toHaveBeenCalledWith("org-1", "file-1"),
    );
    expect(window.open).toHaveBeenCalledWith(
      "https://signed.example/application.pdf",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("shows one saved file for repeated references while keeping both email sources", async () => {
    client.getGoogleProfileFiles.mockResolvedValue({ files: [storedFile,
      { ...storedFile, id: "alias", attachmentId: "rotated" },
      { ...storedFile, id: "second-email", messageId: "m2", threadId: "thread-2", filename: "renamed.pdf" },
    ] });
    render(<ProfileGoogleEmailPanel organizationId="org-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Files" }));
    expect(await screen.findAllByRole("button", { name: "Open file" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /2 source emails/i }));
    expect(screen.getByRole("link", { name: /application.pdf/ })).toHaveAttribute("href", "https://mail.google.com/mail/u/0/#all/thread-1");
    expect(screen.getByRole("link", { name: /renamed.pdf/ })).toHaveAttribute("href", "https://mail.google.com/mail/u/0/#all/thread-2");
  });

  it("keeps different content with the same filename separate and retry records visible", async () => {
    client.getGoogleProfileFiles.mockResolvedValue({ files: [storedFile,
      { ...storedFile, id: "different", contentSha256: "different", storageObjectKey: "different" },
      { ...storedFile, id: "retry", contentSha256: null, storageObjectKey: null, availability: "retry_required" },
    ] });
    render(<ProfileGoogleEmailPanel organizationId="org-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Files" }));
    expect(await screen.findAllByRole("button", { name: "Open file" })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: /Download history/ }));
    expect(screen.getByText("Attachment needs retry")).toBeInTheDocument();
  });

  it("groups repeated failed attempts separately without hiding their record count", async () => {
    const retry = { ...storedFile, contentSha256: null, storageObjectKey: null, availability: "retry_required" };
    client.getGoogleProfileFiles.mockResolvedValue({ files: [storedFile, { ...retry, id: "r1" }, { ...retry, id: "r2", attachmentId: "old-handle" }] });
    render(<ProfileGoogleEmailPanel organizationId="org-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Files" }));
    expect(await screen.findAllByRole("button", { name: "Open file" })).toHaveLength(1);
    expect(screen.queryByText("Attachment needs retry")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Download history.*2 records/ }));
    expect(screen.getAllByText("Attachment needs retry")).toHaveLength(1);
    expect(screen.getByText(/2 saved references/)).toBeInTheDocument();
  });
});

describe("Boss read-only conversation transport", () => {
  it("opens the shared reader through Boss without exposing email mutations", async () => {
    const getBossThread = vi.fn(async () => client.getGoogleProfileEmailThread.getMockImplementation()!());
    render(<ProfileGoogleConversationCard organizationId="org-1" conversation={conversation("thread-1", 2026)}
      readOnly getThread={getBossThread} onFilesCopied={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "2026 Twin Falls County Fair thread-1" }));
    expect(await screen.findByText("We would like to book you again.")).toBeInTheDocument();
    expect(getBossThread).toHaveBeenCalledWith("org-1", "thread-1");
    expect(client.getGoogleProfileEmailThread).not.toHaveBeenCalled();
    expect(screen.getByText("application.pdf")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save attachments to Files" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send reply" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });
});
