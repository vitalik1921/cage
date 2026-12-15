/** @implements CampaignRunner */
export class MemoryCampaignRunner {
  readonly #queued: Map<string, string[]>;
  readonly #paused: Set<string>;
  constructor(queued: Map<string, string[]>, paused: Set<string>) {
    this.#queued = queued;
    this.#paused = paused;
  }
  async pause(campaignId: string): Promise<void> {
    this.#paused.add(campaignId);
  }
  async resume(campaignId: string): Promise<void> {
    this.#paused.delete(campaignId);
    this.#queued.set(campaignId, []);
  }
}
