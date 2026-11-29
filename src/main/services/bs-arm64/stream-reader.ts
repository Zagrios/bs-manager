/**
 * Sequential reader over a stream of chunks that can skip forward: what the archive readers
 * (unity-pkg, openxr tgz) need to read a download once, front to back, without seeking.
 */
export class StreamReader {
    private readonly chunks: AsyncIterator<Buffer | Uint8Array | string>;
    private pending: Buffer = Buffer.alloc(0);
    private ended = false;
    /** Bytes consumed so far */
    public pos = 0;

    public constructor(source: AsyncIterable<Buffer | Uint8Array | string>) {
        this.chunks = source[Symbol.asyncIterator]();
    }

    /** Next chunk into pending (which must be empty); false at the end of the stream. */
    private async fill(): Promise<boolean> {
        while (!this.ended && !this.pending.length) {
            const next = await this.chunks.next();
            if (next.done) {
                this.ended = true;
            } else {
                this.pending = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
            }
        }
        return this.pending.length > 0;
    }

    private take(n: number): Buffer {
        const data = this.pending.subarray(0, n);
        this.pending = this.pending.subarray(data.length);
        this.pos += data.length;
        return data;
    }

    /** At most n bytes, at least one unless the stream ended: for copying data through. */
    public async readSome(n: number): Promise<Buffer> {
        if (!this.pending.length) { await this.fill(); }
        return this.take(n);
    }

    /** Up to n bytes; fewer only at the end of the stream. */
    public async read(n: number): Promise<Buffer> {
        const parts: Buffer[] = [];
        let left = n;
        while (left > 0 && (this.pending.length || await this.fill())) {
            const part = this.take(left);
            parts.push(part);
            left -= part.length;
        }
        return parts.length === 1 ? parts[0] : Buffer.concat(parts);
    }

    /** Exactly n bytes, or an error naming what was truncated. */
    public async readExactly(n: number, what: string): Promise<Buffer> {
        const data = await this.read(n);
        if (data.length < n) { throw new Error(`unexpected end of ${what}`); }
        return data;
    }

    public async skip(n: number, what: string): Promise<void> {
        let left = n;
        while (left > 0) {
            const data = await this.readSome(left);
            if (!data.length) { throw new Error(`unexpected end of ${what}`); }
            left -= data.length;
        }
    }

    public async skipTo(pos: number, what: string): Promise<void> {
        if (pos < this.pos) { throw new Error("cannot seek backwards in stream"); }
        await this.skip(pos - this.pos, what);
    }

    /** Stops reading the source (e.g. a file or network stream). */
    public async close(): Promise<void> {
        this.ended = true;
        this.pending = Buffer.alloc(0);
        await this.chunks.return?.();
    }
}
