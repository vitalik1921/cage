/** @implements Workspaces */
export class MemoryWorkspaces {
  readonly #open = new Map<string, string>();
  async open(customerId: string): Promise<string> {
    const id = `w-${this.#open.size + 1}`;
    this.#open.set(id, customerId);
    return id;
  }
  async close(workspaceId: string): Promise<void> {
    this.#open.delete(workspaceId);
  }
}
