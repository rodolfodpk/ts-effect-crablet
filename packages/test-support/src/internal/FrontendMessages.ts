// Reads what a Postgres client sends (the frontend side of the wire protocol), so that a test can act on ONE statement of ONE connection. Chunks of a TCP
// stream do not follow message boundaries, so what is not a whole message yet is kept for the next chunk.
//
// A statement's text is sent once (`Parse`), and a prepared statement is later run by its name (`Bind`, `Execute`): the names are remembered, so a
// statement is recognised whether or not the client prepares it.

export interface FrontendMessage {
  readonly bytes: Buffer;
  // The statement this message is about, when there is one.
  readonly statement: string | null;
  // Whether the message makes the server run it (`Query`, `Execute`), rather than only prepare it.
  readonly runs: boolean;
  // Whether it ends a statement (`Query`, or the `Sync` after an `Execute`): only then does the server answer.
  readonly ends: boolean;
}

// The first message of a connection has no type byte. These two are requests before it, after which the client starts again.
const SSL_REQUEST = 80877103;
const GSS_REQUEST = 80877104;

// The first byte of a TLS handshake. A startup message begins with its length, whose first byte is 0.
const TLS_HANDSHAKE = 0x16;

const cString = (bytes: Buffer, from: number): { readonly text: string; readonly next: number } => {
  const end = bytes.indexOf(0, from);
  return { text: bytes.toString("utf8", from, end), next: end + 1 };
};

export class FrontendReader {
  private pending: Buffer = Buffer.alloc(0);
  private started = false;
  private encrypted = false;
  private readonly statements = new Map<string, string>();
  private readonly portals = new Map<string, string>();

  // The whole messages in what has arrived so far. Over TLS nothing can be read: each chunk goes on as it is, about no statement.
  push(chunk: Buffer): ReadonlyArray<FrontendMessage> {
    this.encrypted ||= !this.started && this.pending.length === 0 && chunk[0] === TLS_HANDSHAKE;
    if (this.encrypted) return [{ bytes: chunk, statement: null, runs: false, ends: false }];
    this.pending = Buffer.concat([this.pending, chunk]);
    const messages: Array<FrontendMessage> = [];
    for (;;) {
      const typed = this.started ? 1 : 0;
      if (this.pending.length < typed + 4) return messages;
      const length = typed + this.pending.readUInt32BE(typed);
      if (this.pending.length < length) return messages;
      const bytes = this.pending.subarray(0, length);
      this.pending = this.pending.subarray(length);
      messages.push(this.read(bytes));
    }
  }

  private read(bytes: Buffer): FrontendMessage {
    if (!this.started) {
      const code = bytes.readUInt32BE(4);
      this.started = code !== SSL_REQUEST && code !== GSS_REQUEST;
      return { bytes, statement: null, runs: false, ends: false };
    }
    const body = 5;
    switch (String.fromCharCode(bytes[0] ?? 0)) {
      case "Q":
        return { bytes, statement: cString(bytes, body).text, runs: true, ends: true };
      case "P": {
        const name = cString(bytes, body);
        const { text } = cString(bytes, name.next);
        this.statements.set(name.text, text);
        return { bytes, statement: text, runs: false, ends: false };
      }
      case "B": {
        const portal = cString(bytes, body);
        const text = this.statements.get(cString(bytes, portal.next).text) ?? null;
        if (text !== null) this.portals.set(portal.text, text);
        return { bytes, statement: text, runs: false, ends: false };
      }
      case "E":
        return { bytes, statement: this.portals.get(cString(bytes, body).text) ?? null, runs: true, ends: false };
      case "S":
        return { bytes, statement: null, runs: false, ends: true };
      default:
        return { bytes, statement: null, runs: false, ends: false };
    }
  }
}
