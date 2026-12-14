import type { Doc } from "yjs";
import { MSG_PAD_FULL, MSG_PAD_OK } from "../shared/limits";
import { PAD_SAVED_STATE_PREFIX, padSavedStateMessage } from "../shared/protocol";
import type { ConnectionStatus } from "./sync";

type Status = "connecting" | "saved" | "saving" | "offline" | "reconnecting" | "error";

/** The editor displays the durability of the visible revision, regardless of its origin. */
export class PadSession {
  private connection: ConnectionStatus = "connecting";
  private everConnected = false;
  private synced = false;
  private pending = false;
  full = false;
  tooLarge = false;

  constructor(private readonly doc: Doc, private readonly render: () => void) {
    // Includes IndexedDB, other tabs and edits relayed before the room commits.
    // Untouched pads never emit an update and need no storage confirmation.
    doc.on("update", () => {
      if (!this.pending) {
        this.pending = true;
        this.render();
      }
    });
  }

  get connected(): boolean {
    return this.connection === "connected";
  }

  status(online: boolean): Status {
    if (this.tooLarge) return "error";
    if (!online) return "offline";
    if (this.full) return "error";
    if (this.connected && this.synced) return this.pending ? "saving" : "saved";
    return this.everConnected ? "reconnecting" : "connecting";
  }

  onStatus(status: ConnectionStatus): void {
    this.connection = status;
    if (this.connected) {
      this.everConnected = true;
      // The room announces a current limit on each connection.
      this.full = false;
    }
    this.render();
  }

  onSync(synced: boolean): void {
    this.synced = synced;
    this.render();
  }

  onCustomMessage(message: string): void {
    if (message === MSG_PAD_FULL) this.full = true;
    else if (message === MSG_PAD_OK) this.full = false;
    else {
      if (!this.pending || !message.startsWith(PAD_SAVED_STATE_PREFIX)) return;
      if (message !== padSavedStateMessage(this.doc)) return;
      this.pending = false;
    }
    this.render();
  }

  onTooLarge(): void {
    this.tooLarge = true;
    this.render();
  }
}
