import type {
  CollectionRunRequest,
  CollectionRunResult,
  HttpRequest,
  SavedRequest,
} from "@shared/ipc-types";
import { listRequests } from "../database/queries/requests";
import { getResolvedVariables } from "../database/queries/environments";
import { executeRequest } from "../ipc/http-client";

function buildRequestFromSaved(
  saved: SavedRequest,
  variables: Record<string, string>,
): HttpRequest {
  const mergedHeaders: Record<string, string> = {};
  for (const header of saved.headers) {
    if (header.enabled && header.key.trim()) {
      mergedHeaders[header.key] = header.value;
    }
  }

  if (saved.authType === "basic") {
    const username = saved.authConfig?.username ?? "";
    const password = saved.authConfig?.password ?? "";
    mergedHeaders.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  } else if (saved.authType === "bearer") {
    const token = saved.authConfig?.token ?? "";
    mergedHeaders.Authorization = `Bearer ${token}`;
  }

  if (saved.bodyType === "json" && !mergedHeaders["Content-Type"]) {
    mergedHeaders["Content-Type"] = "application/json";
  } else if (
    saved.bodyType === "form-urlencoded" &&
    !mergedHeaders["Content-Type"]
  ) {
    mergedHeaders["Content-Type"] = "application/x-www-form-urlencoded";
  } else if (saved.bodyType === "graphql" && !mergedHeaders["Content-Type"]) {
    mergedHeaders["Content-Type"] = "application/json";
  }

  let url = saved.url;
  const enabledParams = saved.queryParams.filter(
    (param) => param.enabled && param.key.trim(),
  );
  if (enabledParams.length > 0) {
    try {
      const urlObj = new URL(url);
      for (const param of enabledParams) {
        urlObj.searchParams.set(param.key, param.value);
      }
      url = urlObj.toString();
    } catch {
      const query = enabledParams
        .map(
          (param) =>
            `${encodeURIComponent(param.key)}=${encodeURIComponent(param.value)}`,
        )
        .join("&");
      url += (url.includes("?") ? "&" : "?") + query;
    }
  }

  let body: string | undefined;
  if (saved.bodyType && saved.bodyType !== "none") {
    body = saved.bodyContent ?? undefined;
  }

  return {
    method: saved.method,
    url,
    headers: mergedHeaders,
    body,
    variables,
  };
}

export async function runCollection(
  args: CollectionRunRequest,
): Promise<CollectionRunResult> {
  const start = performance.now();
  const requests = listRequests(args.workspaceId, args.collectionId).sort(
    (a, b) => a.sortOrder - b.sortOrder,
  );
  const runtimeVariables: Record<string, string> = {
    ...getResolvedVariables(args.workspaceId),
  };
  const results: CollectionRunResult["results"] = [];

  for (const savedRequest of requests) {
    const requestStart = performance.now();
    const httpRequest = buildRequestFromSaved(savedRequest, runtimeVariables);
    const outcome = await executeRequest(httpRequest);
    const durationMs = Math.round(performance.now() - requestStart);

    if (outcome.success) {
      const passed = outcome.data.statusCode < 400;
      runtimeVariables.last_status = String(outcome.data.statusCode);

      try {
        const parsedBody = JSON.parse(outcome.data.body) as unknown;
        if (
          parsedBody &&
          typeof parsedBody === "object" &&
          !Array.isArray(parsedBody)
        ) {
          for (const [key, value] of Object.entries(
            parsedBody as Record<string, unknown>,
          )) {
            const normalizedKey = key.replace(/[^a-zA-Z0-9_]/g, "_");
            if (!normalizedKey) continue;
            if (
              typeof value === "string" ||
              typeof value === "number" ||
              typeof value === "boolean"
            ) {
              runtimeVariables[`last_${normalizedKey}`] = String(value);
            }
          }
        }
      } catch {
        // Ignore non-JSON responses for chaining extraction.
      }

      results.push({
        requestId: savedRequest.id,
        requestName: savedRequest.name,
        status: passed ? "pass" : "fail",
        statusCode: outcome.data.statusCode,
        error: passed ? null : `HTTP ${outcome.data.statusCode}`,
        durationMs,
      });

      if (!passed && args.stopOnFailure) {
        break;
      }
      continue;
    }

    results.push({
      requestId: savedRequest.id,
      requestName: savedRequest.name,
      status: "fail",
      statusCode: null,
      error: outcome.error,
      durationMs,
    });

    if (args.stopOnFailure) {
      break;
    }
  }

  const passed = results.filter((result) => result.status === "pass").length;
  const failed = results.length - passed;

  return {
    total: results.length,
    passed,
    failed,
    durationMs: Math.round(performance.now() - start),
    results,
  };
}
