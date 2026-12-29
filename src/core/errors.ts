/** Error categories tell the host what kind of fix is needed. */
type ErrorCategory =
  | "input" // caller supplied invalid or conflicting arguments
  | "environment" // toolchain, SDK, device or login missing
  | "project" // the user's project has a problem (compile error, config)
  | "tool" // an external tool failed unexpectedly
  | "evidence" // outcome could not be verified
  | "internal";

const categories: Record<string, ErrorCategory> = {
  RESOURCE_BUSY: "environment",
  STATE_CORRUPT: "environment",
  BASELINE_MISSING: "evidence",
  BASELINE_INCOMPATIBLE: "evidence",
  EVIDENCE_MISSING: "evidence",
  TEST_REPORT_MISSING: "evidence",
  TEST_REPORT_INVALID: "evidence",
  TESTS_MISSING: "evidence",
  INVALID_INPUT: "input",
  NOT_FOUND: "input",
  CONFLICT: "input",
  DEVICE_OUTPUT_INVALID: "evidence",
  SOURCE_MAP_INVALID: "project",
  DELETE_NOT_CONFIRMED: "evidence",
  PROJECT_INVALID: "project",
  ASSERTION_FAILED: "evidence",
  EFFECT_UNCERTAIN: "evidence",
  UI_STALE_REF: "evidence",
  UI_FRAME_STALE: "evidence",
  UI_FRAME_UNAVAILABLE: "evidence",
  UI_VIDEO_INVALID: "evidence",
  UI_VIDEO_START: "environment",
  UI_DEVICE_CHANGED: "environment",
  UI_PERMISSION_BLOCKED: "environment",
  UI_CONTROL_CHANGED: "environment",
  UI_VIDEO_LOST: "environment",
  UI_OBSERVATION_FAILED: "evidence",
};

export class ToolError extends Error {
  /** Protocol handlers use this; tools/call still returns structured tool errors. */
  get rpcCode() { return this.code === "INVALID_INPUT" || this.code === "NOT_FOUND" ? -32602 : -32603; }
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly hint?: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export function invariant(
  condition: unknown,
  code: string,
  message: string,
  details?: Record<string, unknown>,
  hint?: string,
): asserts condition {
  if (!condition) throw new ToolError(code, message, details, hint);
}

export function errorResult(error: unknown) {
  if (error instanceof ToolError)
    return {
      code: error.code,
      category: categories[error.code] ?? categoryFromCode(error.code),
      message: error.message,
      retryable: error.retryable,
      ...(error.hint ? { hint: error.hint } : {}),
      ...(error.details ? { details: error.details } : {}),
    };
  if (error instanceof Error && error.name === "ZodError")
    return { code: "INVALID_INPUT", category: "input" as const, message: error.message, retryable: false };
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))
    return { code: "CANCELLED", category: "tool" as const, message: error.message, retryable: false };
  return {
    code: "INTERNAL",
    category: "internal" as const,
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}

function categoryFromCode(code: string): ErrorCategory {
  if (/_MISSING$|_UNAVAILABLE$|^AUTH_/.test(code)) return "environment";
  if (/_INVALID$|_REQUIRED$|_AMBIGUOUS$|_CONFLICT$/.test(code)) return "input";
  if (/^BUILD_|^PROJECT_|^CHECK_/.test(code)) return "project";
  return "tool";
}
