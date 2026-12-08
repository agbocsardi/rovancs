import type {
  DiffFileResponse,
  DiscardDraftResponse,
  DocumentState,
  FinishPayload,
  FinishResponse,
  RevisionDiffSummary,
  SavePayload,
  SaveResponse,
  SessionInitPayload,
} from "../shared/api.js";

function getSessionTokenFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return new URLSearchParams(window.location.search).get("session");
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly currentDraftId?: string;
  constructor(status: number, message: string, currentDraftId?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.currentDraftId = currentDraftId;
  }
}

async function readJson<T>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  const token = getSessionTokenFromUrl();
  if (token) {
    headers.set("X-Rovancs-Session", token);
  }
  const response = await fetch(input, { ...init, headers });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    let currentDraftId: string | undefined;
    try {
      const payload = (await response.json()) as {
        error?: string;
        message?: string;
        currentDraftId?: string;
      };
      if (payload.error || payload.message) {
        message = payload.error ?? payload.message ?? message;
      }
      if (typeof payload.currentDraftId === "string" && payload.currentDraftId.length > 0) {
        currentDraftId = payload.currentDraftId;
      }
    } catch {
      // Ignore non-JSON error body
    }
    throw new ApiError(response.status, message, currentDraftId);
  }
  return (await response.json()) as T;
}

export async function fetchSession(): Promise<SessionInitPayload> {
  return readJson<SessionInitPayload>("/api/session");
}

export async function fetchFile(filePath: string): Promise<DocumentState> {
  const params = new URLSearchParams({ path: filePath });
  return readJson<DocumentState>(`/api/file?${params.toString()}`);
}

export async function fetchRevisionDiffSummary(
  fromRev: string,
  toRev: string,
): Promise<RevisionDiffSummary> {
  const params = new URLSearchParams({ from: fromRev, to: toRev });
  return readJson<RevisionDiffSummary>(`/api/revisions/diff?${params.toString()}`);
}

export async function fetchFileDiff(
  filePath: string,
  fromRev: string,
  toRev: string,
): Promise<DiffFileResponse> {
  const params = new URLSearchParams({
    path: filePath,
    from: fromRev,
    to: toRev,
  });
  return readJson<DiffFileResponse>(`/api/diff?${params.toString()}`);
}

export async function saveDrafts(payload: SavePayload): Promise<SaveResponse> {
  return readJson<SaveResponse>("/api/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function finishSession(payload: FinishPayload): Promise<FinishResponse> {
  return readJson<FinishResponse>("/api/finish", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function discardPausedDraft(draftId: string): Promise<DiscardDraftResponse> {
  const qs = `?${new URLSearchParams({ id: draftId }).toString()}`;
  return readJson<DiscardDraftResponse>(`/api/draft${qs}`, {
    method: "DELETE",
  });
}
