import type { GoogleWorkspaceEnvironment } from "./google-workspace-env";
import type { GoogleWorkspaceFetch } from "./google-api-types";

const tokenEndpoint = "https://oauth2.googleapis.com/token";
const gmailDraftsEndpoint =
  "https://gmail.googleapis.com/gmail/v1/users/me/drafts";
const gmailMessagesEndpoint =
  "https://gmail.googleapis.com/gmail/v1/users/me/messages";

type GoogleDeliveryClientError = Error & { code: string };

function clientError(code: string): GoogleDeliveryClientError {
  return Object.assign(new Error(code), { code });
}

function validDraftId(value: string): string {
  const draftId = value.trim();
  if (!draftId || !/^[A-Za-z0-9_-]+$/.test(draftId)) {
    throw clientError("GOOGLE_WORKSPACE_GMAIL_DRAFT_ID_INVALID");
  }
  return draftId;
}

function validRaw(value: string): string {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw clientError("GOOGLE_WORKSPACE_GMAIL_MESSAGE_INVALID");
  }
  return value;
}

async function responseJson(
  response: Response,
): Promise<Record<string, unknown>> {
  try {
    const body = await response.json();
    return body && typeof body === "object"
      ? (body as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export type GoogleGmailDeliveryClient = {
  sendGmailMessage(input: { raw: string; threadId?: string }): Promise<{
    messageId: string;
    threadId: string | null;
  }>;
  updateGmailDraft(input: { draftId: string; raw: string }): Promise<{
    draftId: string;
    messageId: string;
    threadId: string | null;
  }>;
  sendGmailDraft(input: {
    draftId: string;
    raw?: string;
    threadId?: string | null;
    beforeSend?: () => Promise<void>;
  }): Promise<{
    messageId: string;
    threadId: string | null;
  }>;
};

export function createGoogleGmailDeliveryClient(input: {
  environment: GoogleWorkspaceEnvironment;
  refreshToken: string;
  fetcher?: GoogleWorkspaceFetch;
  timeoutMs?: number;
  checkMarketing?: (raw: string) => Promise<unknown>;
}): GoogleGmailDeliveryClient {
  const fetcher = input.fetcher ?? fetch;
  const refreshToken = input.refreshToken.trim();
  if (!refreshToken) throw clientError("GOOGLE_WORKSPACE_NOT_AUTHENTICATED");
  const timeoutMs =
    typeof input.timeoutMs === "number" &&
    Number.isFinite(input.timeoutMs) &&
    input.timeoutMs > 0
      ? Math.min(input.timeoutMs, 30_000)
      : 10_000;
  let accessToken: { value: string; expiresAt: number } | null = null;

  async function currentAccessToken(signal: AbortSignal): Promise<string> {
    if (accessToken && Date.now() < accessToken.expiresAt)
      return accessToken.value;
    const response = await fetcher(tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: input.environment.clientId,
        client_secret: input.environment.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
      signal,
    });
    const payload = await responseJson(response);
    if (!response.ok) {
      if (payload.error === "invalid_grant")
        throw clientError("GOOGLE_WORKSPACE_REAUTHORIZATION_REQUIRED");
      throw clientError("GOOGLE_WORKSPACE_OAUTH_TOKEN_REQUEST_FAILED");
    }
    if (typeof payload.access_token !== "string" || !payload.access_token) {
      throw clientError("GOOGLE_WORKSPACE_OAUTH_RESPONSE_INVALID");
    }
    const expiresIn =
      typeof payload.expires_in === "number" &&
      Number.isFinite(payload.expires_in)
        ? Math.max(0, payload.expires_in)
        : 3600;
    accessToken = {
      value: payload.access_token,
      expiresAt: Date.now() + Math.max(0, expiresIn - 60) * 1000,
    };
    return accessToken.value;
  }

  async function bounded<T>(
    uncertainCode: string,
    operation: (token: string, signal: AbortSignal) => Promise<T>,
    beforeOperation?: () => Promise<void>,
  ): Promise<T> {
    const controller = new AbortController();
    let timeout = setTimeout(() => controller.abort(), timeoutMs);
    let operationStarted = false;
    try {
      const token = await currentAccessToken(controller.signal);
      if (beforeOperation) {
        if (controller.signal.aborted)
          throw clientError("OUTREACH_SEND_RECHECK_FAILED");
        clearTimeout(timeout);
        try {
          await beforeOperation();
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("GOOGLE_WORKSPACE_")) throw clientError(error.message);
          throw clientError("OUTREACH_SEND_RECHECK_FAILED");
        }
        timeout = setTimeout(() => controller.abort(), timeoutMs);
      }
      if (controller.signal.aborted) throw clientError("GOOGLE_WORKSPACE_GMAIL_SEND_NOT_ATTEMPTED");
      operationStarted = true;
      return await operation(token, controller.signal);
    } catch (error) {
      if (
        !controller.signal.aborted &&
        error &&
        typeof error === "object" &&
        "code" in error &&
        typeof (error as { code?: unknown }).code === "string"
      ) {
        throw error;
      }
      throw clientError(operationStarted ? uncertainCode : "GOOGLE_WORKSPACE_GMAIL_SEND_NOT_ATTEMPTED");
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    async sendGmailMessage({ raw, threadId }) {
      const safeRaw = validRaw(raw);
      const safeThreadId =
        threadId === undefined ? undefined : validDraftId(threadId);
      return bounded(
        "GOOGLE_WORKSPACE_GMAIL_SEND_OUTCOME_UNCERTAIN",
        async (token, signal) => {
          await input.checkMarketing?.(safeRaw);
          const response = await fetcher(`${gmailMessagesEndpoint}/send`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              raw: safeRaw,
              ...(safeThreadId ? { threadId: safeThreadId } : {}),
            }),
            signal,
          });
          const payload = await responseJson(response);
          if (response.status === 404)
            throw clientError("GOOGLE_WORKSPACE_GMAIL_SOURCE_NOT_FOUND");
          if (!response.ok)
            throw clientError(
              response.status >= 400 &&
                response.status < 500 &&
                response.status !== 408
                ? "GOOGLE_WORKSPACE_GMAIL_SEND_REJECTED"
                : "GOOGLE_WORKSPACE_GMAIL_SEND_OUTCOME_UNCERTAIN",
            );
          if (typeof payload.id !== "string" || !payload.id) {
            throw clientError("GOOGLE_WORKSPACE_GMAIL_SEND_OUTCOME_UNCERTAIN");
          }
          return {
            messageId: payload.id,
            threadId:
              typeof payload.threadId === "string" && payload.threadId
                ? payload.threadId
                : null,
          };
        },
      );
    },

    async updateGmailDraft({ draftId, raw }) {
      const safeDraftId = validDraftId(draftId);
      const safeRaw = validRaw(raw);
      return bounded(
        "GOOGLE_WORKSPACE_GMAIL_DRAFT_OUTCOME_UNCERTAIN",
        async (token, signal) => {
          await input.checkMarketing?.(safeRaw);
          const response = await fetcher(
            `${gmailDraftsEndpoint}/${safeDraftId}`,
            {
              method: "PUT",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ message: { raw: safeRaw } }),
              signal,
            },
          );
          const payload = await responseJson(response);
          if (!response.ok)
            throw clientError("GOOGLE_WORKSPACE_GMAIL_DRAFT_UPDATE_FAILED");
          const message =
            payload.message && typeof payload.message === "object"
              ? (payload.message as Record<string, unknown>)
              : null;
          if (
            typeof payload.id !== "string" ||
            !payload.id ||
            !message ||
            typeof message.id !== "string" ||
            !message.id
          ) {
            throw clientError("GOOGLE_WORKSPACE_GMAIL_DRAFT_OUTCOME_UNCERTAIN");
          }
          return {
            draftId: payload.id,
            messageId: message.id,
            threadId:
              typeof message.threadId === "string" && message.threadId
                ? message.threadId
                : null,
          };
        },
      );
    },

    async sendGmailDraft({ draftId, raw, threadId, beforeSend }) {
      const safeDraftId = validDraftId(draftId);
      let safeRaw = raw === undefined ? undefined : validRaw(raw);
      return bounded(
        "GOOGLE_WORKSPACE_GMAIL_SEND_OUTCOME_UNCERTAIN",
        async (token, signal) => {
          if (input.checkMarketing) {
            if (!safeRaw) {
              const current = await fetcher(`${gmailDraftsEndpoint}/${safeDraftId}?format=raw`, {headers:{authorization:`Bearer ${token}`},signal});
              const draft = await responseJson(current);
              const message = draft.message as { raw?: string; threadId?: string } | undefined;
              if(!current.ok || !message?.raw) throw clientError('GOOGLE_WORKSPACE_GMAIL_DRAFT_READ_REQUIRED');
              safeRaw=validRaw(message.raw);
              threadId=message.threadId;
            }
            await input.checkMarketing(safeRaw);
          }
          const response = await fetcher(`${gmailDraftsEndpoint}/send`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              id: safeDraftId,
              ...(safeRaw
                ? {
                    message: {
                      raw: safeRaw,
                      ...(threadId ? { threadId } : {}),
                    },
                  }
                : {}),
            }),
            signal,
          });
          const payload = await responseJson(response);
          if (!response.ok)
            throw clientError(
              response.status >= 400 &&
                response.status < 500 &&
                response.status !== 408
                ? "GOOGLE_WORKSPACE_GMAIL_SEND_REJECTED"
                : "GOOGLE_WORKSPACE_GMAIL_SEND_OUTCOME_UNCERTAIN",
            );
          if (typeof payload.id !== "string" || !payload.id) {
            throw clientError("GOOGLE_WORKSPACE_GMAIL_SEND_OUTCOME_UNCERTAIN");
          }
          return {
            messageId: payload.id,
            threadId:
              typeof payload.threadId === "string" && payload.threadId
                ? payload.threadId
                : null,
          };
        },
        beforeSend,
      );
    },
  };
}
