/** Readers shared by the provider fetch shims: bounded request-body reads and
 * AWS event-stream CRC primitives. Event-stream frame parsing stays per
 * provider: Bedrock and Kiro differ on byte-array headers and on array-valued
 * exception payloads. */

const MAX_REQUEST_TEXT_BYTES = 16 * 1024 * 1024;

/** Drains `stream` as text, enforcing the byte cap during the read. Returns
 * undefined past the cap; each caller decides whether that refuses the send. */
export async function readStreamTextWithin(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<string | undefined> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      // 根因：读的常是 request.clone() 的 tee 分支，其 cancel 要等另一分支也取消才 resolve，await 会永久挂起。
      if (total > maxBytes) { void reader.cancel().catch(() => undefined); return undefined; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return new TextDecoder().decode(out);
}

async function readLabeledStreamText(stream: ReadableStream<Uint8Array>, label: string): Promise<string> {
  const text = await readStreamTextWithin(stream, MAX_REQUEST_TEXT_BYTES);
  if (text === undefined) throw new Error(`${label} request body exceeds the 16MiB size limit; refusing an unbounded read`);
  return text;
}

/** Request text for the translating shims (Bedrock, Kiro): a body that cannot
 * be read whole refuses the send. */
export async function readFetchRequestText(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  label: string,
): Promise<string> {
  const body = init?.body;
  if (body !== undefined && body !== null) {
    if (typeof body === "string") return body;
    if (body instanceof URLSearchParams) throw new Error(`${label} request body type is unsupported; refusing to send an empty request`);
    if (body instanceof ArrayBuffer) { if (body.byteLength > MAX_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); return new TextDecoder().decode(body); }
    if (ArrayBuffer.isView(body)) { if (body.byteLength > MAX_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)); }
    if (typeof Blob !== "undefined" && body instanceof Blob) { if (body.size > MAX_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); if (typeof body.stream === "function") return await readLabeledStreamText(body.stream() as ReadableStream<Uint8Array>, label); const t = await body.text(); if (new TextEncoder().encode(t).length > MAX_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); return t; }
    if (body instanceof ReadableStream) return await readLabeledStreamText(body, label);
    throw new Error(`${label} request body type is unsupported; refusing to send an empty request`);
  }
  if (input instanceof Request) {
    const cloned = input.clone();
    if (cloned.body === null) return "";
    return await readLabeledStreamText(cloned.body, label);
  }
  throw new Error(`${label} request body is missing; refusing to send an empty request`);
}

const CRC32_TABLE: readonly number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table.push(c >>> 0);
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function readUint32Be(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! * 2 ** 24 + bytes[offset + 1]! * 2 ** 16 + bytes[offset + 2]! * 2 ** 8 + bytes[offset + 3]!;
}
