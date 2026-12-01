export class RoomMembershipQueue {
  private readonly pending = new Map<string, Promise<void>>();

  async run<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const operation = (this.pending.get(sessionId) ?? Promise.resolve()).then(work);
    const settled = operation.then(() => {}, () => {});
    this.pending.set(sessionId, settled);
    try {
      return await operation;
    } finally {
      if (this.pending.get(sessionId) === settled) this.pending.delete(sessionId);
    }
  }
}
