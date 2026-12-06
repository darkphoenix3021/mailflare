import type { B2HttpMetadata } from "@/lib/storage/b2-types";

// D1 is already part of Mailflare's free Cloudflare deployment. Keep each SQL value well below D1's 2 MB
// per-row limit and each full object below the 50 MB query-result ceiling. Free-plan quota exhaustion fails
// closed with Cloudflare's D1 error; it never changes the account to usage billing.
const CHUNK_BYTES = 1024 * 1024;
export const D1_OBJECT_MAX_BYTES = 40 * 1024 * 1024;
type PutValue = ArrayBuffer | ArrayBufferView | string | ReadableStream | Blob | null;
type PutOptions = { httpMetadata?: B2HttpMetadata | Headers; customMetadata?: Record<string, string> };
type StoredObject = { object_key: string; size: number; etag: string; uploaded_at: number; http_metadata: string; custom_metadata: string };

async function toBuffer(value: PutValue): Promise<ArrayBuffer> {
	if (value === null) return new ArrayBuffer(0);
	if (typeof value === "string") return new TextEncoder().encode(value).buffer as ArrayBuffer;
	if (value instanceof ArrayBuffer) return value;
	if (ArrayBuffer.isView(value)) return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
	if (value instanceof Blob) return value.arrayBuffer();
	return new Response(value).arrayBuffer();
}

function metadata(options?: PutOptions) {
	const source = options?.httpMetadata;
	const http: B2HttpMetadata = source instanceof Headers
		? { contentType: source.get("content-type") ?? undefined, contentDisposition: source.get("content-disposition") ?? undefined, cacheControl: source.get("cache-control") ?? undefined }
		: source ?? {};
	return { http, custom: options?.customMetadata ?? {} };
}

function parseJson<T>(value: string | null | undefined, fallback: T): T {
	try { return value ? JSON.parse(value) as T : fallback; } catch { return fallback; }
}

async function hash(bytes: ArrayBuffer): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)].map((part) => part.toString(16).padStart(2, "0")).join("");
}

function asBuffer(bytes: Uint8Array): ArrayBuffer { return bytes.slice().buffer as ArrayBuffer; }

export class D1StoredObject {
	readonly uploaded: Date;
	readonly httpMetadata: B2HttpMetadata;
	readonly customMetadata: Record<string, string>;
	readonly etag: string;
	private readonly response: Response;
	constructor(readonly key: string, private readonly fullSize: number, bytes: Uint8Array, row?: StoredObject) {
		this.etag = row?.etag ?? "";
		this.uploaded = new Date((row?.uploaded_at ?? Date.now()) * 1000);
		this.httpMetadata = parseJson(row?.http_metadata, {});
		this.customMetadata = parseJson(row?.custom_metadata, {});
		this.response = new Response(bytes.slice().buffer as ArrayBuffer);
	}
	get size() { return this.fullSize; }
	get httpEtag() { return `"${this.etag}"`; }
	get version() { return this.etag; }
	get body(): ReadableStream<Uint8Array> { return this.response.body ?? new Blob([]).stream(); }
	get bodyUsed() { return this.response.bodyUsed; }
	arrayBuffer() { return this.response.arrayBuffer(); }
	text() { return this.response.text(); }
	json<T>() { return this.response.json() as Promise<T>; }
	blob() { return this.response.blob(); }
	writeHttpMetadata(headers: Headers) {
		if (this.httpMetadata.contentType) headers.set("Content-Type", this.httpMetadata.contentType);
		if (this.httpMetadata.contentDisposition) headers.set("Content-Disposition", this.httpMetadata.contentDisposition);
		if (this.httpMetadata.cacheControl) headers.set("Cache-Control", this.httpMetadata.cacheControl);
	}
}

/** D1-backed implementation of the R2 methods Mailflare uses, for installations that must stay on Cloudflare Free. */
export class D1ObjectBucket {
	constructor(private readonly db: D1Database) {}

	private async stored(key: string) {
		return this.db.prepare("SELECT object_key, size, etag, uploaded_at, http_metadata, custom_metadata FROM mailflare_objects WHERE object_key = ?")
			.bind(key).first<StoredObject>();
	}

	private async readBytes(key: string, start: number, end: number): Promise<Uint8Array> {
		if (end <= start) return new Uint8Array(0);
		const first = Math.floor(start / CHUNK_BYTES);
		const last = Math.floor((end - 1) / CHUNK_BYTES);
		const rows = await this.db.prepare("SELECT chunk_index, data FROM mailflare_object_chunks WHERE object_key = ? AND chunk_index BETWEEN ? AND ? ORDER BY chunk_index")
			.bind(key, first, last).all<{ chunk_index: number; data: ArrayBuffer | Uint8Array }>();
		const output = new Uint8Array(end - start);
		for (const row of rows.results) {
			const chunk = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data);
			const chunkStart = row.chunk_index * CHUNK_BYTES;
			const from = Math.max(start, chunkStart);
			const to = Math.min(end, chunkStart + chunk.byteLength);
			if (to > from) output.set(chunk.subarray(from - chunkStart, to - chunkStart), from - start);
		}
		return output;
	}

	async get(key: string, options?: { range?: { offset?: number; length?: number; suffix?: number } }): Promise<D1StoredObject | null> {
		const row = await this.stored(key);
		if (!row) return null;
		const range = options?.range;
		const start = range?.suffix != null ? Math.max(0, row.size - Math.max(0, range.suffix)) : Math.min(row.size, Math.max(0, range?.offset ?? 0));
		const end = range?.length != null ? Math.min(row.size, start + Math.max(0, range.length)) : row.size;
		return new D1StoredObject(key, row.size, await this.readBytes(key, start, end), row);
	}

	async head(key: string): Promise<D1StoredObject | null> {
		const row = await this.stored(key);
		return row ? new D1StoredObject(key, row.size, new Uint8Array(0), row) : null;
	}

	private async putBytes(key: string, bytes: ArrayBuffer, options?: PutOptions) {
		if (bytes.byteLength > D1_OBJECT_MAX_BYTES) throw new Error(`D1 free storage supports objects up to ${D1_OBJECT_MAX_BYTES / 1024 / 1024} MiB`);
		const details = metadata(options);
		const digest = await hash(bytes);
		const uploadedAt = Math.floor(Date.now() / 1000);
		const statements = [
			this.db.prepare("DELETE FROM mailflare_object_chunks WHERE object_key = ?").bind(key),
			this.db.prepare("DELETE FROM mailflare_objects WHERE object_key = ?").bind(key),
			this.db.prepare("INSERT INTO mailflare_objects (object_key, size, etag, uploaded_at, http_metadata, custom_metadata) VALUES (?, ?, ?, ?, ?, ?)")
				.bind(key, bytes.byteLength, digest, uploadedAt, JSON.stringify(details.http), JSON.stringify(details.custom)),
		];
		const data = new Uint8Array(bytes);
		for (let offset = 0, index = 0; offset < data.byteLength; offset += CHUNK_BYTES, index++) {
			const chunk = data.slice(offset, Math.min(data.byteLength, offset + CHUNK_BYTES));
			statements.push(this.db.prepare("INSERT INTO mailflare_object_chunks (object_key, chunk_index, data) VALUES (?, ?, ?)").bind(key, index, asBuffer(chunk)));
		}
		await this.db.batch(statements);
		return new D1StoredObject(key, bytes.byteLength, new Uint8Array(0), { object_key: key, size: bytes.byteLength, etag: digest, uploaded_at: uploadedAt, http_metadata: JSON.stringify(details.http), custom_metadata: JSON.stringify(details.custom) });
	}

	async put(key: string, value: PutValue, options?: PutOptions): Promise<D1StoredObject> {
		return this.putBytes(key, await toBuffer(value), options);
	}

	async delete(keys: string | string[]): Promise<void> {
		const list = [...new Set(Array.isArray(keys) ? keys : [keys])];
		for (let i = 0; i < list.length; i += 40) {
			const batch = list.slice(i, i + 40);
			const placeholders = batch.map(() => "?").join(",");
			await this.db.batch([
				this.db.prepare(`DELETE FROM mailflare_object_chunks WHERE object_key IN (${placeholders})`).bind(...batch),
				this.db.prepare(`DELETE FROM mailflare_objects WHERE object_key IN (${placeholders})`).bind(...batch),
			]);
		}
	}

	async list(options: { prefix?: string; cursor?: string; limit?: number } = {}) {
		const prefix = options.prefix ?? "";
		const limit = Math.max(1, Math.min(options.limit ?? 1000, 1000));
		const cursor = options.cursor || "";
		const rows = await this.db.prepare("SELECT object_key, size, etag, uploaded_at, http_metadata, custom_metadata FROM mailflare_objects WHERE object_key > ? AND substr(object_key, 1, ?) = ? ORDER BY object_key LIMIT ?")
			.bind(cursor, prefix.length, prefix, limit + 1).all<StoredObject>();
		const truncated = rows.results.length > limit;
		const visible = truncated ? rows.results.slice(0, limit) : rows.results;
		return {
			objects: visible.map((row) => new D1StoredObject(row.object_key, row.size, new Uint8Array(0), row)),
			truncated,
			cursor: truncated ? visible[visible.length - 1]?.object_key : undefined,
		};
	}

	async createMultipartUpload(key: string, options?: PutOptions) {
		const uploadId = crypto.randomUUID();
		const details = metadata(options);
		await this.db.prepare("INSERT INTO mailflare_object_uploads (upload_id, object_key, http_metadata, custom_metadata, created_at) VALUES (?, ?, ?, ?, ?)")
			.bind(uploadId, key, JSON.stringify(details.http), JSON.stringify(details.custom), Math.floor(Date.now() / 1000)).run();
		return this.resumeMultipartUpload(key, uploadId);
	}

	resumeMultipartUpload(key: string, uploadId: string) {
		return {
			key,
			uploadId,
			uploadPart: async (partNumber: number, value: PutValue) => {
				if (!Number.isInteger(partNumber) || partNumber < 1) throw new Error("Invalid part number");
				const data = new Uint8Array(await toBuffer(value));
				if (data.byteLength > D1_OBJECT_MAX_BYTES) throw new Error("A D1-backed upload part cannot exceed 40 MiB");
				const chunks = Math.ceil(data.byteLength / CHUNK_BYTES);
				const statements = [this.db.prepare("DELETE FROM mailflare_object_upload_chunks WHERE upload_id = ? AND part_number = ?").bind(uploadId, partNumber)];
				for (let offset = 0, index = 0; offset < data.byteLength; offset += CHUNK_BYTES, index++) {
					statements.push(this.db.prepare("INSERT INTO mailflare_object_upload_chunks (upload_id, part_number, chunk_index, data) VALUES (?, ?, ?, ?)")
						.bind(uploadId, partNumber, index, asBuffer(data.slice(offset, Math.min(data.byteLength, offset + CHUNK_BYTES)))));
				}
				if (chunks === 0) statements.push(this.db.prepare("INSERT INTO mailflare_object_upload_chunks (upload_id, part_number, chunk_index, data) VALUES (?, ?, 0, ?)").bind(uploadId, partNumber, asBuffer(data)));
				await this.db.batch(statements);
				return { partNumber, etag: await hash(asBuffer(data)) };
			},
			abort: async () => {
				await this.db.batch([
					this.db.prepare("DELETE FROM mailflare_object_upload_chunks WHERE upload_id = ?").bind(uploadId),
					this.db.prepare("DELETE FROM mailflare_object_uploads WHERE upload_id = ?").bind(uploadId),
				]);
			},
			complete: async (parts: { partNumber: number; etag: string }[]) => {
				const upload = await this.db.prepare("SELECT object_key, http_metadata, custom_metadata FROM mailflare_object_uploads WHERE upload_id = ?").bind(uploadId)
					.first<{ object_key: string; http_metadata: string; custom_metadata: string }>();
				if (!upload || upload.object_key !== key) throw new Error("Multipart upload was not found");
				const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
				if (!ordered.length || new Set(ordered.map((part) => part.partNumber)).size !== ordered.length) throw new Error("Invalid multipart part list");
				const result = await this.db.prepare("SELECT part_number, chunk_index, data FROM mailflare_object_upload_chunks WHERE upload_id = ? ORDER BY part_number, chunk_index")
					.bind(uploadId).all<{ part_number: number; chunk_index: number; data: ArrayBuffer | Uint8Array }>();
				const byPart = new Map<number, Uint8Array[]>();
				for (const row of result.results) {
					const chunks = byPart.get(row.part_number) ?? [];
					chunks[row.chunk_index] = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data);
					byPart.set(row.part_number, chunks);
				}
				const partBytes: Uint8Array[] = [];
				let total = 0;
				for (const part of ordered) {
					const chunks = byPart.get(part.partNumber);
					if (!chunks) throw new Error("A multipart part is missing");
					const size = chunks.reduce((sum, chunk) => sum + (chunk?.byteLength ?? 0), 0);
					const bytes = new Uint8Array(size);
					let offset = 0;
					for (const chunk of chunks) { if (!chunk) throw new Error("A multipart part is incomplete"); bytes.set(chunk, offset); offset += chunk.byteLength; }
					if (await hash(asBuffer(bytes)) !== part.etag) throw new Error("A multipart part failed its integrity check");
					total += bytes.byteLength;
					if (total > D1_OBJECT_MAX_BYTES) throw new Error("D1 free storage supports files up to 40 MiB");
					partBytes.push(bytes);
				}
				const all = new Uint8Array(total);
				let offset = 0;
				for (const bytes of partBytes) { all.set(bytes, offset); offset += bytes.byteLength; }
				const object = await this.putBytes(key, asBuffer(all), { httpMetadata: parseJson(upload.http_metadata, {}), customMetadata: parseJson(upload.custom_metadata, {}) });
				await this.db.batch([
					this.db.prepare("DELETE FROM mailflare_object_upload_chunks WHERE upload_id = ?").bind(uploadId),
					this.db.prepare("DELETE FROM mailflare_object_uploads WHERE upload_id = ?").bind(uploadId),
				]);
				return object;
			},
		};
	}
}

export function openD1Bucket(db: D1Database): R2Bucket { return new D1ObjectBucket(db) as unknown as R2Bucket; }
