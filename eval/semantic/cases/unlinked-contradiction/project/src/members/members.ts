/** @implements Members */
export class MemoryMembers {
  readonly #active = new Set<string>();
  async invite(workspaceId: string, email: string): Promise<string> {
    const id = `${workspaceId}:${email}`;
    this.#active.add(id);
    return id;
  }
  async remove(memberId: string): Promise<void> {
    this.#active.delete(memberId);
  }
  async isRecipient(memberId: string): Promise<boolean> {
    return this.#active.has(memberId);
  }
}
