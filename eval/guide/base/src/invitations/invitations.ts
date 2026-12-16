const DAILY_LIMIT = 20;
const DAY = 24 * 60 * 60 * 1000;
const VALID_FOR = 7 * 60 * 60 * 1000;

export interface Invitation {
  id: string;
  workspaceId: string;
  email: string;
  sentAt: number;
}

/** @implements Invitations */
export class MemoryInvitations {
  readonly #sent = new Map<string, Invitation>();

  invite(workspaceId: string, email: string, now: number): Invitation {
    const today = Math.floor(now / DAY);
    const sentToday = [...this.#sent.values()].filter((invitation) => invitation.workspaceId === workspaceId && Math.floor(invitation.sentAt / DAY) === today).length;
    if (sentToday >= DAILY_LIMIT) throw new Error("daily limit reached");
    const invitation = { id: `i${this.#sent.size + 1}`, workspaceId, email, sentAt: now };
    this.#sent.set(invitation.id, invitation);
    return invitation;
  }

  accept(invitationId: string, now: number): Invitation {
    const invitation = this.#sent.get(invitationId);
    if (invitation === undefined) throw new Error("unknown invitation");
    if (now - invitation.sentAt > VALID_FOR) throw new Error("invitation expired");
    this.#sent.delete(invitationId);
    return invitation;
  }
}
