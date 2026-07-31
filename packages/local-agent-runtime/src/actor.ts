export class SessionActor {
  readonly #tails = new Map<string, Promise<void>>();

  run<T>(sessionId: string, operation: () => Promise<T> | T): Promise<T> {
    const previous = this.#tails.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => next);
    this.#tails.set(sessionId, tail);

    return previous
      .catch(() => undefined)
      .then(operation)
      .finally(() => {
        release();
        if (this.#tails.get(sessionId) === tail) {
          this.#tails.delete(sessionId);
        }
      });
  }
}
