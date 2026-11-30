type TraceExportStatus =
  | {state: "accepted"}
  | {state: "partial"; rejectedSpans: string}
  | {state: "failed"; httpStatus?: number};

// Called by the telemetry path after the run checkpoint. Only the count and
// status are suitable for persistence. Collectors can reflect private data
// in errorMessage, an HTTP response body, or a thrown transport error.
export async function sendTraceBatch(send: () => Promise<Response>): Promise<TraceExportStatus> {
  try {
    const response = await send();
    if (response.status !== 200) return {state: "failed", httpStatus: response.status};
    const result = await response.json() as {partialSuccess?: {rejectedSpans?: string; errorMessage?: string}};
    if (!result || typeof result !== "object" || Array.isArray(result)) return {state: "failed"};
    if (result.partialSuccess === undefined) return {state: "accepted"};
    const count = String(result.partialSuccess.rejectedSpans ?? 0);
    if (!/^\d+$/.test(count)) return {state: "failed"};
    if (BigInt(count) === 0n && !result.partialSuccess.errorMessage) return {state: "accepted"};
    return {state: "partial", rejectedSpans: count};
  } catch {
    return {state: "failed"};
  }
}
