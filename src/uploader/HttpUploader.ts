import { Logger } from 'edumeet-common';
import { open } from 'fs/promises';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { pipeline } from 'stream/promises';
import { HttpConfig } from './samplesUploadUri';
import { Uploader, UploadOptions } from './Uploader';

const logger = new Logger('HttpUploader');

const DEFAULT_MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_BASE_DELAY_MS = 100;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What an attempt got back; the body of the answer is never read. */
type Answer = { ok: boolean, status: number, statusText: string };

/** 429 and 5xx are worth another go; other 4xx mean the request itself is wrong. */
const isRetriable = (status: number): boolean => status === 429 || status >= 500;

/**
 * Release the response body.
 *
 * Nothing here ever reads one, and Node's fetch (undici) keeps the underlying
 * connection tied up until the body is consumed or cancelled. Leaving them
 * dangling costs us connection reuse and, under retry or load, leaks sockets —
 * so every response is discarded on every path out of the attempt.
 */
const discardBody = async (response: Response): Promise<void> => {
	try {
		await response.body?.cancel();
	} catch {
		// Already consumed, already errored, or a stubbed fetch with no body at
		// all. Nothing left to release either way, and the upload does not care.
	}
};

/**
 * POST a staged file, streamed from disk at the pace the connection takes it,
 * so it is never in memory whole: a client's samples can be larger than the
 * memory the node has. Not through fetch, which reads a streamed request body
 * as fast as the disk gives it and so holds the file in memory after all. The
 * timeout is for a connection that goes silent, not for the whole upload.
 */
const postFile = async (target: string, sourcePath: string, headers: Record<string, string>): Promise<Answer> => {
	const handle = await open(sourcePath, 'r');
	const file = handle.createReadStream({ autoClose: false });

	try {
		const length = (await handle.stat()).size;
		const send = new URL(target).protocol === 'https:' ? httpsRequest : httpRequest;

		return await new Promise<Answer>((resolve, reject) => {
			let answer: Answer | undefined;
			// A collector may refuse a request before it has the whole body (401, 413) and close
			// the connection, so sending the rest, or reading the rest of the answer, fails. Once
			// there is a refusal, that failure is not a network failure: the refusal stands and
			// decides whether to try again. An early 2xx does not stand: the file may not all
			// have arrived, so the failure counts.
			const fail = (error: Error) => (answer && !answer.ok ? resolve(answer) : reject(error));

			const request = send(target, { method: 'POST', headers: { ...headers, 'content-length': String(length) }, timeout: REQUEST_TIMEOUT_MS }, (response) => {
				const status = response.statusCode ?? 0;
				const received: Answer = { ok: status >= 200 && status < 300, status, statusText: response.statusMessage ?? '' };

				answer = received;
				// Read to the end, so the connection is released.
				response.resume();
				response.on('end', () => resolve(received));
				response.on('error', fail);
			});

			request.on('timeout', () => request.destroy(new Error(`POST ${target} timed out`)));
			request.on('error', fail);
			pipeline(file, request).catch(fail);
		});
	} finally {
		file.destroy();
		await handle.close();
	}
};

/**
 * POSTs objects to an HTTP endpoint.
 *
 * The key is appended to the base path, so a key of `some/path/object.json` is
 * POSTed to `<baseUrl>/some/path/object.json` with the payload as the raw body.
 * That mirrors the layout the S3 uploader produces, so a receiver sees the same
 * hierarchy whichever backend is configured.
 */
export class HttpUploader implements Uploader {
	public readonly stats = {
		ongoingUploads: 0,
		completedUploads: 0,
		failedUploads: 0,
	};
	public readonly deleteAfterUpload: boolean;

	private readonly baseUrl: string;
	private readonly token?: string;
	private readonly maxAttempts: number;
	private readonly fetchImpl: typeof fetch;

	/**
	 * @param config resolved by `parseSamplesUploadUri()`
	 * @param fetchImpl injectable, primarily so tests can stub the transport
	 */
	public constructor(config: HttpConfig, fetchImpl: typeof fetch = fetch) {
		this.baseUrl = config.url;
		this.token = config.token;
		this.maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
		this.fetchImpl = fetchImpl;
		// An uploader only exists when one was explicitly configured, so staging
		// files are transient by default and only kept when asked for.
		this.deleteAfterUpload = config.deleteAfterUpload ?? true;
	}

	public async upload({ key, body, sourcePath, contentType }: UploadOptions): Promise<void> {
		this.stats.ongoingUploads++;

		try {
			if (sourcePath === undefined && body === undefined) {
				throw new Error(`upload() neither body nor sourcePath given [key: ${key}]`);
			}

			const target = this.buildUrl(key);

			await this.post(target, contentType, async (headers) => {
				// A staged file is opened again for each attempt: a stream is read once.
				if (sourcePath !== undefined) return postFile(target, sourcePath, headers);

				const response = await this.fetchImpl(target, {
					method: 'POST',
					headers,
					body,
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				});

				await discardBody(response);

				return response;
			});

			this.stats.completedUploads++;
		} catch (error) {
			this.stats.failedUploads++;

			throw error;
		} finally {
			this.stats.ongoingUploads--;
		}
	}

	/** One logical upload, with at most `maxAttempts` requests including the first. */
	private async post(
		target: string,
		contentType: string,
		// eslint-disable-next-line no-unused-vars
		attempt: (headers: Record<string, string>) => Promise<Answer>,
	): Promise<void> {
		const headers = {
			'content-type': contentType,
			...(this.token && { authorization: `Bearer ${this.token}` }),
		};
		let lastError: Error | undefined;

		for (let count = 1; count <= this.maxAttempts; count++) {
			if (count > 1) await delay(RETRY_BASE_DELAY_MS * (2 ** (count - 2)));

			let answer: Answer;

			try {
				answer = await attempt(headers);
			} catch (error) {
				// Network failure or timeout, both worth retrying.
				lastError = error as Error;

				continue;
			}

			if (answer.ok) {
				logger.debug('post() uploaded [url: %s, status: %d]', target, answer.status);

				return;
			}

			lastError = new Error(`POST ${target} failed with ${answer.status} ${answer.statusText}`);

			if (!isRetriable(answer.status)) break;
		}

		throw lastError;
	}

	/** Append the logical key to the base path, escaping each segment. */
	private buildUrl(key: string): string {
		const path = key
			.split('/')
			.filter(Boolean)
			.map(encodeURIComponent)
			.join('/');

		return `${this.baseUrl}/${path}`;
	}
}
