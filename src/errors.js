/** An error with an HTTP status, shown to whoever made the call. */
export class BoardError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
