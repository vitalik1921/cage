/** @implements Delivery */
export class QueueDelivery {
  readonly #queue: Map<string, string[]>;
  constructor(queue: Map<string, string[]>) {
    this.#queue = queue;
  }
  async deliver(campaignId: string): Promise<string[]> {
    const messages = this.#queue.get(campaignId) ?? [];
    this.#queue.set(campaignId, []);
    return messages;
  }
}
