import type { GoogleWorkspaceReadClient } from "../google-workspace/google-api-types";
import { MarketingSuppressionService } from "./service";
/** Fair, resumable lanes: historical requests cannot starve labeled requests or existing drafts. */
export async function syncMarketingOptOuts(
  service: MarketingSuppressionService,
  client: GoogleWorkspaceReadClient,
  account: { id: string; email: string },
) {
  if (
    !client.listMessagePage ||
    !client.getSyncThreadDetail ||
    !client.listGmailDrafts ||
    !client.getGmailDraftRaw
  )
    throw new Error("MARKETING_SYNC_CLIENT_REQUIRED");
  const state =
    (
      await service.db.query(
        "SELECT * FROM marketing_opt_out_sync WHERE connection_id=$1",
        [account.id],
      )
    ).rows[0] ?? {};
  const stage = state.stage ?? "labels";
  const lanes = {
    labels: {
      cursor: "label_cursor",
      completed: "label_completed_at",
      next: "requests",
    },
    requests: {
      cursor: "request_cursor",
      completed: "request_completed_at",
      next: "drafts",
    },
    drafts: {
      cursor: "draft_cursor",
      completed: "draft_completed_at",
      next: "labels",
    },
  } as const;
  const lane = lanes[stage as keyof typeof lanes];
  if (!lane) throw new Error("MARKETING_SYNC_STATE_INVALID");
  const cursor = state[lane.cursor],
    completed = state[lane.completed];
  if (
    completed &&
    !cursor &&
    Date.now() - new Date(completed).getTime() < 300000
  ) {
    await service.db.query(
      "UPDATE marketing_opt_out_sync SET stage=$2,updated_at=now() WHERE connection_id=$1",
      [account.id, lane.next],
    );
    return;
  }
  const started =
    stage === "requests"
      ? (state.request_started_at ?? new Date())
      : new Date();
  let next: string | null = null;
  if (stage === "drafts") {
    const page = await client.listGmailDrafts("", cursor ?? undefined);
    for (const draft of page.drafts) {
      try {
        const raw = await client.getGmailDraftRaw(draft.id);
        await service.flagDraft(account.id, draft.id, raw.raw);
      } catch (error) {
        if ((error as any)?.code?.includes("SOURCE_NOT_FOUND")) continue;
        if (!(error as any)?.code?.startsWith("MARKETING_")) throw error;
        await service.db.query(
          `INSERT INTO marketing_draft_flags(connection_id,draft_id,recipients,blocked) VALUES($1,$2,'[]',true) ON CONFLICT(connection_id,draft_id) DO UPDATE SET blocked=true,checked_at=now()`,
          [account.id, draft.id],
        );
        await service.review(
          account.id,
          draft.id,
          "",
          "draft_recipient_review",
          "Draft recipient syntax needs manual review. The draft was retained.",
        );
      }
    }
    next = page.nextPageToken;
  } else {
    const label = (await client.listLabels()).find(
      (l) => l.name === "AZ - Marketing Opt-Outs",
    );
    const after =
      stage === "requests" && completed
        ? ` after:${Math.floor(new Date(completed).getTime() / 1000) - 86400}`
        : "";
    const before =
      stage === "requests"
        ? ` before:${Math.floor(new Date(started).getTime() / 1000) + 1}`
        : "";
    const page =
      stage === "labels" && !label
        ? { messages: [], nextPageToken: null }
        : await client.listMessagePage({
            maxResults: 10,
            pageToken: cursor,
            query:
              stage === "labels"
                ? 'label:"AZ - Marketing Opt-Outs"'
                : "-in:sent -in:drafts" + after + before,
          });
    for (const id of new Set(page.messages.map((m) => m.threadId))) {
      try {
        await service.observeThread(
          account.id,
          account.email,
          await client.getSyncThreadDetail(id),
          label?.id,
        );
      } catch (error) {
        if (!(error as any)?.code?.includes("SOURCE_NOT_FOUND")) throw error;
      }
    }
    next = page.nextPageToken;
  }
  // Column names come exclusively from the fixed lane map, never a request or provider value.
  await service.db.query(
    `INSERT INTO marketing_opt_out_sync(connection_id,stage,${lane.cursor},${lane.completed},request_started_at)
  VALUES($1,$2,$3,CASE WHEN $4 THEN $5::timestamptz ELSE NULL END,CASE WHEN $6 THEN $5::timestamptz ELSE NULL END)
  ON CONFLICT(connection_id) DO UPDATE SET stage=$2,${lane.cursor}=$3,
  ${lane.completed}=CASE WHEN $4 THEN $5::timestamptz ELSE marketing_opt_out_sync.${lane.completed} END,
  request_started_at=CASE WHEN $6 THEN $5::timestamptz WHEN $7 THEN NULL ELSE marketing_opt_out_sync.request_started_at END,updated_at=now()`,
    [
      account.id,
      lane.next,
      next,
      !next,
      started,
      stage === "requests" && !!next,
      stage === "requests" && !next,
    ],
  );
}
