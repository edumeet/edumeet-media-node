import { Logger } from 'edumeet-common';
import { createWriteStream } from 'fs';
import { FileHandle, open, unlink } from 'fs/promises';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';
import { createGzip, gzip } from 'zlib';
import { COMPRESSED_COPY_SUFFIX } from './compressedCopy';
import { S3Config } from './samplesUploadUri';
import { Uploader, UploadOptions } from './Uploader';

import type { S3Client, S3ClientConfig } from '@aws-sdk/client-s3';

const logger = new Logger('S3Uploader');

// In the thread pool, not on the event loop that carries the media node's signalling.
const gzipAsync = promisify(gzip);

const DEFAULT_MAX_ATTEMPTS = 3;

/**
 * A connection that goes silent this long fails the request, which counts as a
 * network failure and is tried again. Without it a store that stops reading
 * holds an upload, and its slot in the upload queue, until the node restarts.
 */
const IDLE_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;
const RETRY_BASE_DELAY_MS = 100;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** No answer (a network failure), 429 and 5xx are worth another go; other answers mean the request itself is wrong. */
const isRetriable = (error: unknown): boolean => {
	const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;

	return status === undefined || status === 429 || status >= 500;
};

type S3Module = typeof import('@aws-sdk/client-s3');

type S3Sdk = {
	client: S3Client;
	PutObjectCommand: S3Module['PutObjectCommand'];
	HeadObjectCommand: S3Module['HeadObjectCommand'];
};

/**
 * Uploads to S3 or any S3-compatible store.
 *
 * Owns the bucket and the optional key prefix from the parsed URI, so callers
 * pass plain relative keys and never have to know about either.
 */
export class S3Uploader implements Uploader {
	public readonly stats = {
		ongoingUploads: 0,
		completedUploads: 0,
		failedUploads: 0,
	};

	public readonly deleteAfterUpload: boolean;

	/** Store `compressible` uploads gzip-compressed (`?compress=gzip`). */
	public readonly compress: boolean;

	/** Attempts for a file, which the SDK does not retry: it cannot read a stream twice. */
	private readonly maxAttempts: number;

	private readonly bucket: string;
	private readonly keyPrefix?: string;
	private readonly clientConfig: S3ClientConfig;
	private readonly injectedClient?: S3Client;

	/** In-flight or settled SDK load; see `ensureSdk()`. */
	private sdk?: Promise<S3Sdk>;

	/** Set once `ensureSdk()` resolves. Undefined before the first upload. */
	private client?: S3Client;

	/**
	 * @param config resolved by `parseSamplesUploadUri()`
	 * @param client pre-built client, primarily so tests can inject a stub
	 */
	public constructor(config: S3Config, client?: S3Client) {
		const { bucket, keyPrefix, region, endpoint, forcePathStyle, credentials, maxAttempts } = config;

		this.bucket = bucket;
		this.keyPrefix = keyPrefix;
		this.injectedClient = client;
		this.clientConfig = {
			...(region && { region }),
			...(endpoint && { endpoint }),
			forcePathStyle,
			...(credentials && { credentials }),
			...(maxAttempts && { maxAttempts }),
			requestHandler: { requestTimeout: IDLE_TIMEOUT_MS, connectionTimeout: CONNECT_TIMEOUT_MS, throwOnRequestTimeout: true },
		};

		// An uploader only exists when one was explicitly configured, so staging
		// files are transient by default and only kept when asked for.
		this.deleteAfterUpload = config.deleteAfterUpload ?? true;
		this.compress = config.compress === 'gzip';
		this.maxAttempts = maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
	}

	/**
	 * `@aws-sdk/client-s3` is a large require() graph, so it is pulled in on the
	 * first upload rather than at module load. Media nodes without an `s3://`
	 * upload URI never construct this class, and so never pay for the SDK.
	 *
	 * The promise is memoised, so concurrent uploads share a single import and a
	 * single client.
	 */
	private async ensureSdk(): Promise<S3Sdk> {
		this.sdk ??= Promise.resolve().then(() => {
			// require() works in both the compiled CJS runtime and Jest without
			// --experimental-vm-modules; dynamic import() does not.
			// eslint-disable-next-line @typescript-eslint/no-require-imports
			const { S3Client: S3ClientCtor, PutObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3') as S3Module;

			this.client = this.injectedClient ?? new S3ClientCtor(this.clientConfig);
			logger.debug('ensureSdk() aws sdk loaded [bucket: %s]', this.bucket);

			return { client: this.client, PutObjectCommand, HeadObjectCommand };
		});

		return this.sdk;
	}

	public async upload({ key, body, sourcePath, contentType, compressible }: UploadOptions): Promise<void> {
		const targetKey = this.buildKey(key);

		this.stats.ongoingUploads++;

		try {
			if (sourcePath !== undefined) {
				await this.uploadFile(targetKey, sourcePath, contentType, this.compress && compressible === true);
			} else {
				if (body === undefined) {
					throw new Error(`upload() neither body nor sourcePath given [key: ${targetKey}]`);
				}

				const { client, PutObjectCommand } = await this.ensureSdk();
				const raw = typeof body === 'string' ? Buffer.from(body) : body;

				// Compressed, it is the same object to a browser, which undoes the
				// Content-Encoding by itself; the size before compression goes along, so
				// `head()` can still say whether a file was uploaded.
				await client.send(new PutObjectCommand({
					Bucket: this.bucket,
					Key: targetKey,
					ContentType: contentType,
					...(this.compress && compressible
						? { Body: await gzipAsync(raw), ContentEncoding: 'gzip', Metadata: { 'source-size': String(raw.length) } }
						: { Body: body }),
				}));
			}

			logger.debug('upload() uploaded [key: %s]', targetKey);
			this.stats.completedUploads++;
		} catch (error) {
			this.stats.failedUploads++;

			throw error;
		} finally {
			this.stats.ongoingUploads--;
		}
	}

	/**
	 * A staged file, streamed from disk: a client's samples can be larger than the
	 * memory the node has, so they are never read whole. Compressed, the file is
	 * first written compressed next to the original, because S3 needs the length
	 * of what it gets before the first byte.
	 */
	private async uploadFile(targetKey: string, sourcePath: string, contentType: string, compress: boolean): Promise<void> {
		const { client, PutObjectCommand } = await this.ensureSdk();
		const copy = compress ? `${sourcePath}${COMPRESSED_COPY_SUFFIX}` : undefined;

		try {
			let metadata: Record<string, string> | undefined;

			if (copy) {
				const source = await open(sourcePath, 'r');

				try {
					// The size this copy was made from, so `head()` compares it with the staged file.
					metadata = { 'source-size': String((await source.stat()).size) };
					await pipeline(source.createReadStream({ autoClose: false }), createGzip(), createWriteStream(copy));
				} finally {
					await source.close();
				}
			}

			for (let attempt = 1; ; attempt++) {
				if (attempt > 1) await delay(RETRY_BASE_DELAY_MS * (2 ** (attempt - 2)));

				// Opened for each attempt: a stream that one attempt has read cannot be sent again.
				const handle: FileHandle = await open(copy ?? sourcePath, 'r');
				const stream = handle.createReadStream({ autoClose: false });

				try {
					await client.send(new PutObjectCommand({
						Bucket: this.bucket,
						Key: targetKey,
						ContentType: contentType,
						ContentLength: (await handle.stat()).size,
						Body: stream,
						...(metadata && { ContentEncoding: 'gzip', Metadata: metadata }),
					}));

					return;
				} catch (error) {
					if (attempt >= this.maxAttempts || !isRetriable(error)) throw error;

					logger.debug({ err: error }, 'uploadFile() attempt %d failed, trying again [key: %s]', attempt, targetKey);
				} finally {
					stream.destroy();
					await handle.close();
				}
			}
		} finally {
			if (copy) await unlink(copy).catch(() => undefined);
		}
	}

	public async head(key: string): Promise<{ size: number } | undefined> {
		const { client, HeadObjectCommand } = await this.ensureSdk();

		try {
			const { ContentLength, Metadata } = await client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: this.buildKey(key) }));
			const stored = Metadata?.['source-size'];
			const sourceSize = stored === undefined ? NaN : Number(stored);

			// Stored compressed: the size of what was compressed.
			if (Number.isSafeInteger(sourceSize) && sourceSize >= 0) return { size: sourceSize };

			return { size: ContentLength ?? 0 };
		} catch (error) {
			if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return undefined;

			throw error;
		}
	}

	/** Prefix a logical key with the optional key prefix from the URI. */
	private buildKey(key: string): string {
		return this.keyPrefix ? `${this.keyPrefix}/${key}` : key;
	}
}
