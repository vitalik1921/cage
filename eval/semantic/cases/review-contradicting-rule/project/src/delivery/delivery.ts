/** @implements Delivery */
export class QueueDelivery {
  readonly #queue: Map<string, string[]>;
  readonly #held: ReadonlySet<string>;
  constructor(queue: Map<string, string[]>, held: ReadonlySet<string>) {
    this.#queue = queue;
    this.#held = held;
  }
  async deliver(campaignId: string): Promise<string[]> {
    if (this.#held.has(campaignId)) return [];
    const messages = this.#queue.get(campaignId) ?? [];
    this.#queue.set(campaignId, []);
    return messages;
  }
}
