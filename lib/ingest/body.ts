import "server-only";
import { IngestError } from "./errors";

const MAX_BODY_BYTES = 32 * 1024;

/**
 * Reads a small JSON request body. Requiring `application/json` means a
 * cross-site form can't trigger these routes without a CORS preflight.
 */
export async function readJsonBody(request: Request): Promise<unknown> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    throw new IngestError("invalid-input", "Expected a JSON request.");
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new IngestError("invalid-input", "Request is too large.");
  try {
    return JSON.parse(text);
  } catch {
    throw new IngestError("invalid-input", "Invalid JSON.");
  }
}
