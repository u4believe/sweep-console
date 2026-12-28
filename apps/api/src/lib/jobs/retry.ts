/** "Not finished, nothing wrong: ask me again later." Not counted as a failure. */
export class RetryLater extends Error {
  constructor(message: string, public readonly delayMs: number) {
    super(message);
    this.name = "RetryLater";
  }
}
