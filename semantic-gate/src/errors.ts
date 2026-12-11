export type ErrorKind = "usage" | "provider";

export class SemanticGateError extends Error {
  constructor(
    message: string,
    readonly kind: ErrorKind,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "SemanticGateError";
  }
}
