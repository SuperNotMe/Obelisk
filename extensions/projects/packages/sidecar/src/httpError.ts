/* oxlint-disable effecttsgo/extends-native-error -- standalone non-Effect sidecar HTTP error type */
export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}
