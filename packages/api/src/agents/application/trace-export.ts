import protobuf from "protobufjs/minimal.js";

type TraceExportStatus =
  | {state: "accepted"}
  | {state: "partial"; rejectedSpans: string}
  | {state: "failed"; httpStatus?: number};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

async function readResponseBytes(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        throw new Error("OTLP response exceeds the size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

// ExportTraceServiceResponse has one message field (partial_success, field 1).
// Its fields are rejected_spans (int64, field 1) and error_message (string, field 2).
function decodeProtobufResponse(bytes: Uint8Array) {
  const response = protobuf.Reader.create(bytes);
  let rejectedSpans = "0";
  let hasWarning = false;
  while (response.pos < response.len) {
    const tag = response.uint32();
    if (tag !== 0x0a) {
      response.skipType(tag & 7);
      continue;
    }
    const partial = protobuf.Reader.create(response.bytes());
    while (partial.pos < partial.len) {
      const field = partial.uint32();
      if (field === 0x08) rejectedSpans = partial.int64().toString();
      else if (field === 0x12) hasWarning = partial.bytes().length > 0;
      else partial.skipType(field & 7);
    }
  }
  return {rejectedSpans, hasWarning};
}

function decodeJsonResponse(bytes: Uint8Array) {
  const result = JSON.parse(new TextDecoder().decode(bytes)) as {
    partialSuccess?: {rejectedSpans?: unknown; errorMessage?: unknown};
  };
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid OTLP response");
  const partial = result.partialSuccess;
  if (partial === undefined) return {rejectedSpans: "0", hasWarning: false};
  if (!partial || typeof partial !== "object" || Array.isArray(partial)) throw new Error("Invalid OTLP partial success");
  const count = partial.rejectedSpans ?? "0";
  if (typeof count !== "string" && !(typeof count === "number" && Number.isSafeInteger(count))) {
    throw new Error("Invalid OTLP rejection count");
  }
  return {rejectedSpans: String(count), hasWarning: typeof partial.errorMessage === "string" && partial.errorMessage.length > 0};
}

// Collectors can reflect private data in warnings, response bodies, and errors.
// Retain only the status and rejected span count.
export async function sendTraceBatch(send: () => Promise<Response>): Promise<TraceExportStatus> {
  try {
    const response = await send();
    if (response.status !== 200) return {state: "failed", httpStatus: response.status};
    const bytes = await readResponseBytes(response);
    const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    const {rejectedSpans, hasWarning} = contentType === "application/x-protobuf"
      ? decodeProtobufResponse(bytes)
      : decodeJsonResponse(bytes);
    if (!/^\d{1,19}$/.test(rejectedSpans) || BigInt(rejectedSpans) > 9223372036854775807n) return {state: "failed"};
    if (BigInt(rejectedSpans) === 0n && !hasWarning) return {state: "accepted"};
    return {state: "partial", rejectedSpans};
  } catch {
    return {state: "failed"};
  }
}
