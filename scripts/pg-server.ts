// PGlite served over TCP for local runs and tests, one session at a time.
import { createServer, type Socket } from "node:net";
import type { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketHandler, type PGLiteSocketHandlerOptions } from "@electric-sql/pglite-socket";

interface Item {
  handlerId: number;
  message: Uint8Array;
  onData: (data: Uint8Array) => void;
  resolve: (bytes: number) => void;
  reject: (e: unknown) => void;
}

const READY_FOR_QUERY = 0x5a; // 'Z'
const IDLE = 0x49; // 'I'
const SYNC = new Uint8Array([0x53, 0, 0, 0, 4]);

function readyStatus(chunks: Uint8Array[]): number | null {
  const out = Buffer.concat(chunks);
  let status: number | null = null;
  for (let at = 0; at + 5 <= out.length; at += 1 + out.readInt32BE(at + 1)) {
    if (out[at] === READY_FOR_QUERY && at + 5 < out.length) status = out[at + 5]!;
  }
  return status;
}

export class SessionQueue {
  #db: PGlite;
  #queue: Item[] = [];
  #owner: number | null = null;
  #active: number | null = null;
  #gone = new Set<number>();
  #running = false;

  constructor(db: PGlite) {
    this.#db = db;
  }

  enqueue(handlerId: number, message: Uint8Array, onData: (data: Uint8Array) => void): Promise<number> {
    return new Promise((resolve, reject) => {
      this.#queue.push({ handlerId, message, onData, resolve, reject });
      void this.#run();
    });
  }

  async #run(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      for (;;) {
        if (this.#owner !== null && this.#gone.has(this.#owner)) await this.#release().catch(() => {});
        const i = this.#owner === null ? (this.#queue.length ? 0 : -1) : this.#queue.findIndex((q) => q.handlerId === this.#owner);
        if (i < 0) return;
        const item = this.#queue.splice(i, 1)[0]!;
        const out: Uint8Array[] = [];
        let bytes = 0;
        let failed: { e: unknown } | null = null;
        this.#active = item.handlerId;
        try {
          await this.#db.runExclusive(() =>
            this.#db.execProtocolRawStream(item.message, {
              onRawData: (data) => {
                bytes += data.length;
                out.push(data.slice());
                item.onData(data);
              },
            }),
          );
        } catch (e) {
          failed = { e };
        } finally {
          this.#active = null;
        }
        if (failed) this.#owner = this.#db.isInTransaction() ? item.handlerId : null;
        else this.#owner = readyStatus(out) === IDLE ? null : item.handlerId;
        if (this.#owner === null) this.#gone.delete(item.handlerId);
        if (failed) item.reject(failed.e);
        else item.resolve(bytes);
      }
    } finally {
      this.#running = false;
    }
  }

  async #release(): Promise<void> {
    const owner = this.#owner!;
    try {
      await this.#db.runExclusive(() => this.#db.execProtocolRawStream(SYNC, { onRawData: () => {} }));
      if (this.#db.isInTransaction()) await this.#db.exec("ROLLBACK");
    } finally {
      this.#owner = null;
      this.#gone.delete(owner);
    }
  }

  getQueueLength(): number {
    return this.#queue.length;
  }

  clearQueueForHandler(handlerId: number): void {
    this.#queue = this.#queue.filter((q) => {
      if (q.handlerId !== handlerId) return true;
      q.reject(new Error("Handler disconnected"));
      return false;
    });
  }

  async clearTransactionIfNeeded(handlerId: number): Promise<void> {
    if (this.#owner !== handlerId && this.#active !== handlerId) return;
    this.#gone.add(handlerId);
    await this.#run();
  }
}

export async function servePGlite(db: PGlite, port: number): Promise<{ url: string; port: number; stop: () => Promise<void> }> {
  await db.waitReady;
  const queue = new SessionQueue(db) as unknown as PGLiteSocketHandlerOptions["queryQueue"];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    new PGLiteSocketHandler({ queryQueue: queue, closeOnDetach: true }).attach(socket).catch(() => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  const bound = (server.address() as { port: number }).port;
  return {
    url: `postgresql://postgres:postgres@127.0.0.1:${bound}/postgres?sslmode=disable`,
    port: bound,
    stop: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
