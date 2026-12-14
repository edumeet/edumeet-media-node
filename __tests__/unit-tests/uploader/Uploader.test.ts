import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Logger } from 'edumeet-common';
import { access, mkdtemp, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import { Readable } from 'stream';
import { gunzipSync } from 'zlib';
import { createUploader } from '../../../src/uploader/Uploader';
import { S3Uploader } from '../../../src/uploader/S3Uploader';
import { HttpUploader } from '../../../src/uploader/HttpUploader';
import { HttpConfig, parseSamplesUploadUri, S3Config } from '../../../src/uploader/samplesUploadUri';

const EMPTY_ENV: NodeJS.ProcessEnv = {};

/** Narrow the parsed union to the member each uploader expects. */
const s3Config = (raw: string, env: NodeJS.ProcessEnv = EMPTY_ENV): S3Config => {
	const config = parseSamplesUploadUri(raw, env);

	if (config.type !== 's3') throw new Error(`expected an s3 config, got "${config.type}"`);

	return config;
};

const httpConfig = (raw: string, env: NodeJS.ProcessEnv = EMPTY_ENV): HttpConfig => {
	const config = parseSamplesUploadUri(raw, env);

	if (config.type !== 'http') throw new Error(`expected an http config, got "${config.type}"`);

	return config;
};

const stubFetch = (...responses: Partial<Response>[]) => {
	const impl = jest.fn();

	for (const response of responses) {
		impl.mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', ...response } as Response);
	}

	return impl as unknown as jest.MockedFunction<typeof fetch>;
};

/** The bytes a streamed body carried, read while the upload was running (the uploader closes the stream after). */
const streamed = new WeakMap<object, Buffer>();

const readStream = async (stream: Readable): Promise<Buffer> => {
	const chunks: Buffer[] = [];

	for await (const chunk of stream) chunks.push(Buffer.from(chunk));

	return Buffer.concat(chunks);
};

const stubClient = () => {
	const send = jest.fn().mockImplementation(async (command: PutObjectCommand) => {
		const body = command.input?.Body;

		if (body instanceof Readable) streamed.set(command, await readStream(body));

		return {};
	});

	return { send, client: { send } as unknown as S3Client };
};

const lastCommand = (send: jest.Mock): PutObjectCommand => send.mock.calls[send.mock.calls.length - 1][0];

/** What the last command sent: a streamed file as its bytes, anything else as given. */
const sentBody = (send: jest.Mock): unknown => {
	const command = lastCommand(send);

	return streamed.get(command) ?? command.input.Body;
};

type Received = { url?: string, headers: Record<string, string | string[] | undefined>, body: string };

/** A local collector that answers with `statuses` in turn (then 200), and keeps what it received. */
const collector = async (...statuses: number[]) => {
	const received: Received[] = [];
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];

		request.on('data', (chunk: Buffer) => chunks.push(chunk));
		request.on('end', () => {
			received.push({ url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString() });
			response.statusCode = statuses[received.length - 1] ?? 200;
			response.end('ignored');
		});
	});

	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/s`,
		received,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
};

describe('createUploader', () => {
	test('returns undefined when no value is given', () => {
		expect(createUploader(undefined)).toBeUndefined();
	});

	test('returns undefined for a valueless flag (minimist yields true)', () => {
		expect(createUploader(true)).toBeUndefined();
	});

	test('returns undefined for a malformed value instead of throwing', () => {
		expect(createUploader('s3://bucket?regoin=eu-north-1')).toBeUndefined();
		expect(createUploader('my-bucket//http://minio:9000')).toBeUndefined();
		expect(createUploader('s3://key:secret@bucket')).toBeUndefined();
	});

	test('disables uploads and logs a credential-free warning for endpoint userinfo', () => {
		const warn = jest.fn();
		const spy = jest.spyOn(Logger.prototype, 'warn', 'get').mockReturnValue(warn);

		try {
			expect(createUploader('s3://bucket?endpoint=https%3A%2F%2Falice%3Aprivate-value%40host')).toBeUndefined();
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][1]).toMatch(/credentials must not be embedded/);
			expect(JSON.stringify(warn.mock.calls)).not.toMatch(/alice|private-value/i);
		} finally {
			spy.mockRestore();
		}
	});

	test('builds an S3Uploader for a valid value', () => {
		expect(createUploader('s3://bucket/prod?region=eu-north-1')).toBeInstanceOf(S3Uploader);
	});

	test('builds an HttpUploader for an http(s) value', () => {
		expect(createUploader('http://collector/samples')).toBeInstanceOf(HttpUploader);
		expect(createUploader('https://collector/samples')).toBeInstanceOf(HttpUploader);
	});

	test('accepts the bare bucket shorthand', () => {
		expect(createUploader('my-bucket')).toBeInstanceOf(S3Uploader);
	});
});

describe('S3Uploader', () => {
	test('sends the body to the configured bucket under the given key', async () => {
		const { send, client } = stubClient();
		const uploader = new S3Uploader(s3Config('s3://samples'), client);

		await uploader.upload({ key: 'room/call/summary.json', body: '{"a":1}', contentType: 'application/json' });

		expect(send).toHaveBeenCalledTimes(1);
		expect(lastCommand(send).input).toMatchObject({
			Bucket: 'samples',
			Key: 'room/call/summary.json',
			Body: '{"a":1}',
			ContentType: 'application/json',
		});
	});

	test('prepends the key prefix from the URI', async () => {
		const { send, client } = stubClient();
		const uploader = new S3Uploader(s3Config('s3://samples/prod/eu'), client);

		await uploader.upload({ key: 'room/call/summary.json', body: 'x', contentType: 'application/json' });

		expect(lastCommand(send).input.Key).toBe('prod/eu/room/call/summary.json');
	});

	test('leaves the key untouched when the URI has no prefix', async () => {
		const { send, client } = stubClient();
		const uploader = new S3Uploader(s3Config('s3://samples'), client);

		await uploader.upload({ key: 'room/call/c.jsonl', body: 'x', contentType: 'application/x-ndjson' });

		expect(lastCommand(send).input.Key).toBe('room/call/c.jsonl');
	});

	test('propagates client failures to the caller', async () => {
		const { send, client } = stubClient();

		send.mockRejectedValueOnce(new Error('no such bucket'));

		const uploader = new S3Uploader(s3Config('s3://samples'), client);

		await expect(uploader.upload({ key: 'k', body: 'x', contentType: 'application/json' })).rejects.toThrow('no such bucket');
	});
});

describe('S3Uploader - head', () => {
	test('returns the size of an existing object under the prefixed key', async () => {
		const { send, client } = stubClient();
		const uploader = new S3Uploader(s3Config('s3://samples/prod'), client);

		send.mockResolvedValueOnce({ ContentLength: 42 });

		await expect(uploader.head('room/call/c.jsonl')).resolves.toEqual({ size: 42 });
		expect(lastCommand(send).input).toMatchObject({ Bucket: 'samples', Key: 'prod/room/call/c.jsonl' });
	});

	test('returns undefined when there is no object', async () => {
		const { send, client } = stubClient();
		const uploader = new S3Uploader(s3Config('s3://samples'), client);

		send.mockRejectedValueOnce(Object.assign(new Error('NotFound'), { $metadata: { httpStatusCode: 404 } }));

		await expect(uploader.head('room/call/c.jsonl')).resolves.toBeUndefined();
	});

	test('propagates any other failure', async () => {
		const { send, client } = stubClient();
		const uploader = new S3Uploader(s3Config('s3://samples'), client);

		send.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { $metadata: { httpStatusCode: 403 } }));

		await expect(uploader.head('room/call/c.jsonl')).rejects.toThrow('Forbidden');
	});
});

describe('S3Uploader - compress=gzip', () => {
	const sourceFile = async (text: string) => {
		const dir = await mkdtemp(join(tmpdir(), 'uploader-'));
		const sourcePath = join(dir, 'client.jsonl');

		await writeFile(sourcePath, text);

		return sourcePath;
	};

	test('stores a compressible file gzip-compressed, with its size before compression', async () => {
		const { send, client } = stubClient();
		const text = '{"n":1}\n{"n":2}\n'.repeat(50);
		const uploader = new S3Uploader(s3Config('s3://samples?compress=gzip'), client);

		await uploader.upload({ key: 'room/call/client.jsonl', sourcePath: await sourceFile(text), contentType: 'application/x-ndjson', compressible: true });

		const { ContentEncoding, ContentType, ContentLength, Metadata } = lastCommand(send).input;
		const Body = sentBody(send) as Buffer;

		expect(ContentEncoding).toBe('gzip');
		expect(ContentType).toBe('application/x-ndjson');
		expect(Metadata).toEqual({ 'source-size': String(Buffer.byteLength(text)) });
		expect(gunzipSync(Body).toString()).toBe(text);
		expect(Body.length).toBeLessThan(Buffer.byteLength(text));
		expect(ContentLength).toBe(Body.length);
	});

	test('leaves what is not compressible as it is, such as call summaries', async () => {
		const { send, client } = stubClient();
		const uploader = new S3Uploader(s3Config('s3://samples?compress=gzip'), client);

		await uploader.upload({ key: 'room/call/call-summary.json', body: '{"a":1}', contentType: 'application/json' });

		const input = lastCommand(send).input;

		expect(input.ContentEncoding).toBeUndefined();
		expect(input.Metadata).toBeUndefined();
		expect(input.Body).toBe('{"a":1}');
	});

	test('without the parameter nothing is compressed', async () => {
		const { send, client } = stubClient();
		const uploader = new S3Uploader(s3Config('s3://samples'), client);

		await uploader.upload({ key: 'k.jsonl', sourcePath: await sourceFile('{"n":1}\n'), contentType: 'application/x-ndjson', compressible: true });

		expect(lastCommand(send).input.ContentEncoding).toBeUndefined();
		expect(String(sentBody(send))).toBe('{"n":1}\n');
	});

	test('head reports the size before compression, so a stored file is recognised', async () => {
		const { send, client } = stubClient();
		const uploader = new S3Uploader(s3Config('s3://samples?compress=gzip'), client);

		send.mockResolvedValueOnce({ ContentLength: 41, Metadata: { 'source-size': '1600' } });
		await expect(uploader.head('k.jsonl')).resolves.toEqual({ size: 1600 });

		send.mockResolvedValueOnce({ ContentLength: 41, Metadata: { 'source-size': 'nonsense' } });
		await expect(uploader.head('k.jsonl')).resolves.toEqual({ size: 41 });

		send.mockResolvedValueOnce({ ContentLength: 41 });
		await expect(uploader.head('k.jsonl')).resolves.toEqual({ size: 41 });
	});

	test('only gzip, and only for S3', () => {
		expect(() => parseSamplesUploadUri('s3://samples?compress=brotli', EMPTY_ENV)).toThrow(/compress/);
		expect(() => parseSamplesUploadUri('https://collector.example.com/x?compress=gzip', EMPTY_ENV)).toThrow(/unknown parameter/);
		expect(s3Config('s3://samples?compress=gzip').compress).toBe('gzip');
		expect(s3Config('s3://samples').compress).toBeUndefined();
	});
});

describe('S3Uploader - sourcePath', () => {
	test('reads the file and uploads its contents under the prefixed key', async () => {
		const { send, client } = stubClient();
		const dir = await mkdtemp(join(tmpdir(), 'uploader-'));
		const sourcePath = join(dir, 'client.jsonl');

		await writeFile(sourcePath, '{"n":1}\n{"n":2}\n');

		const uploader = new S3Uploader(s3Config('s3://samples/prod'), client);

		await uploader.upload({ key: 'room/call/client.jsonl', sourcePath, contentType: 'application/x-ndjson' });

		const { Bucket, Key, ContentType } = lastCommand(send).input;

		expect(Bucket).toBe('samples');
		expect(Key).toBe('prod/room/call/client.jsonl');
		expect(ContentType).toBe('application/x-ndjson');
		expect(String(sentBody(send))).toBe('{"n":1}\n{"n":2}\n');
	});

	test('rejects when the file is missing', async () => {
		const { client } = stubClient();
		const uploader = new S3Uploader(s3Config('s3://samples'), client);

		await expect(uploader.upload({ key: 'k', sourcePath: '/nope/missing.jsonl', contentType: 'application/x-ndjson' })).rejects.toThrow();
	});

	test('does not delete the source file after successful upload (cleanup is ObserverService-owned)', async () => {
		const { client } = stubClient();
		const dir = await mkdtemp(join(tmpdir(), 'uploader-delete-'));
		const sourcePath = join(dir, 'client.jsonl');

		await writeFile(sourcePath, '{"n":1}\n');

		const uploader = new S3Uploader(s3Config('s3://samples?deleteAfterUpload=true'), client);

		await uploader.upload({ key: 'room/call/client.jsonl', sourcePath, contentType: 'application/x-ndjson' });

		await expect(access(sourcePath)).resolves.toBeUndefined();
	});
});

describe('S3Uploader - staged files are streamed', () => {
	const staged = async (text: string) => {
		const dir = await mkdtemp(join(tmpdir(), 'uploader-stream-'));
		const sourcePath = join(dir, 'call__client__1.jsonl');

		await writeFile(sourcePath, text);

		return { dir, sourcePath };
	};
	const failure = (status: number) => Object.assign(new Error(`status ${status}`), { $metadata: { httpStatusCode: status } });

	test('sends a stream with the length of the file, never the file read whole', async () => {
		const { send, client } = stubClient();
		const text = '{"n":1}\n'.repeat(1000);
		const { sourcePath } = await staged(text);

		await new S3Uploader(s3Config('s3://samples'), client).upload({ key: 'k.jsonl', sourcePath, contentType: 'application/x-ndjson' });

		const { Body, ContentLength } = lastCommand(send).input;

		expect(Body).toBeInstanceOf(Readable);
		expect(ContentLength).toBe(text.length);
		expect(String(sentBody(send))).toBe(text);
	});

	test('tries a file again with a fresh stream after a 5xx or a network failure, as often as maxAttempts allows', async () => {
		const { send, client } = stubClient();
		const text = '{"n":2}\n'.repeat(100);
		const { sourcePath } = await staged(text);
		const bodies: string[] = [];

		send.mockImplementationOnce(async (command: PutObjectCommand) => {
			bodies.push(String(await readStream(command.input.Body as Readable)));
			throw failure(503);
		});
		send.mockImplementationOnce(async (command: PutObjectCommand) => {
			bodies.push(String(await readStream(command.input.Body as Readable)));
			throw new Error('ECONNRESET');
		});

		await new S3Uploader(s3Config('s3://samples?maxAttempts=3'), client).upload({ key: 'k.jsonl', sourcePath, contentType: 'application/x-ndjson' });

		expect(send).toHaveBeenCalledTimes(3);
		expect([ ...bodies, String(sentBody(send)) ]).toEqual([ text, text, text ]);
	});

	test('gives up on a 4xx at once, and after maxAttempts otherwise', async () => {
		const { send, client } = stubClient();
		const { sourcePath } = await staged('{"n":3}\n');

		send.mockRejectedValueOnce(failure(403));
		await expect(new S3Uploader(s3Config('s3://samples?maxAttempts=3'), client)
			.upload({ key: 'k.jsonl', sourcePath, contentType: 'application/x-ndjson' })).rejects.toThrow('status 403');
		expect(send).toHaveBeenCalledTimes(1);

		send.mockClear();
		send.mockRejectedValueOnce(failure(500)).mockRejectedValueOnce(failure(502));
		await expect(new S3Uploader(s3Config('s3://samples?maxAttempts=2'), client)
			.upload({ key: 'k.jsonl', sourcePath, contentType: 'application/x-ndjson' })).rejects.toThrow('status 502');
		expect(send).toHaveBeenCalledTimes(2);
	});

	test('removes the compressed copy after the upload, also when it failed', async () => {
		const { send, client } = stubClient();
		const { dir, sourcePath } = await staged('{"n":4}\n'.repeat(100));
		const uploader = new S3Uploader(s3Config('s3://samples?compress=gzip&maxAttempts=1'), client);

		await uploader.upload({ key: 'a.jsonl', sourcePath, contentType: 'application/x-ndjson', compressible: true });
		expect(await readdir(dir)).toEqual([ 'call__client__1.jsonl' ]);

		send.mockRejectedValueOnce(failure(500));
		await expect(uploader.upload({ key: 'b.jsonl', sourcePath, contentType: 'application/x-ndjson', compressible: true })).rejects.toThrow();
		expect(await readdir(dir)).toEqual([ 'call__client__1.jsonl' ]);
	});
});

describe('HttpUploader', () => {
	test('POSTs the body to the base URL with the key appended', async () => {
		const impl = stubFetch({});
		const uploader = new HttpUploader(httpConfig('https://collector/samples'), impl);

		await uploader.upload({ key: 'room/call/client.jsonl', body: '{"n":1}', contentType: 'application/x-ndjson' });

		const [ url, init ] = impl.mock.calls[0];

		expect(url).toBe('https://collector/samples/room/call/client.jsonl');
		expect(init?.method).toBe('POST');
		expect(init?.body).toBe('{"n":1}');
		expect((init?.headers as Record<string, string>)['content-type']).toBe('application/x-ndjson');
	});

	test('sends a bearer token when one is configured', async () => {
		const impl = stubFetch({});
		const config = httpConfig('https://collector/s?credentialsEnv=COLLECTOR', { COLLECTOR_TOKEN: 't0ken' });

		await new HttpUploader(config, impl).upload({ key: 'k', body: 'x', contentType: 'application/json' });

		expect((impl.mock.calls[0][1]?.headers as Record<string, string>).authorization).toBe('Bearer t0ken');
	});

	test('omits the authorization header when no token is configured', async () => {
		const impl = stubFetch({});

		await new HttpUploader(httpConfig('https://collector/s'), impl).upload({ key: 'k', body: 'x', contentType: 'application/json' });

		expect((impl.mock.calls[0][1]?.headers as Record<string, string>).authorization).toBeUndefined();
	});

	test('escapes each key segment', async () => {
		const impl = stubFetch({});

		await new HttpUploader(httpConfig('https://collector/s'), impl).upload({ key: 'room a/call#1/c.jsonl', body: 'x', contentType: 'application/json' });

		expect(impl.mock.calls[0][0]).toBe('https://collector/s/room%20a/call%231/c.jsonl');
	});

	test('retries a 5xx and resolves once it succeeds', async () => {
		const impl = stubFetch({ ok: false, status: 503, statusText: 'Service Unavailable' }, {});

		await new HttpUploader(httpConfig('https://collector/s?maxAttempts=3'), impl).upload({ key: 'k', body: 'x', contentType: 'application/json' });

		expect(impl).toHaveBeenCalledTimes(2);
	});

	test('does not retry a 4xx', async () => {
		const impl = stubFetch({ ok: false, status: 400, statusText: 'Bad Request' });

		await expect(new HttpUploader(httpConfig('https://collector/s?maxAttempts=3'), impl).upload({ key: 'k', body: 'x', contentType: 'application/json' }))
			.rejects.toThrow(/400 Bad Request/);
		expect(impl).toHaveBeenCalledTimes(1);
	});

	test('gives up after maxAttempts', async () => {
		const impl = stubFetch({ ok: false, status: 500, statusText: 'Server Error' }, { ok: false, status: 500, statusText: 'Server Error' });

		await expect(new HttpUploader(httpConfig('https://collector/s?maxAttempts=2'), impl).upload({ key: 'k', body: 'x', contentType: 'application/json' }))
			.rejects.toThrow(/500 Server Error/);
		expect(impl).toHaveBeenCalledTimes(2);
	});

	test('retries a network failure', async () => {
		const impl = jest.fn()
			.mockRejectedValueOnce(new Error('ECONNREFUSED'))
			.mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK' } as Response) as unknown as jest.MockedFunction<typeof fetch>;

		await new HttpUploader(httpConfig('https://collector/s?maxAttempts=2'), impl).upload({ key: 'k', body: 'x', contentType: 'application/json' });

		expect(impl).toHaveBeenCalledTimes(2);
	});

	test('reads the file and POSTs its contents, with its type, length and token', async () => {
		const server = await collector();
		const dir = await mkdtemp(join(tmpdir(), 'http-uploader-'));
		const sourcePath = join(dir, 'client.jsonl');

		await writeFile(sourcePath, '{"n":1}\n');

		try {
			await new HttpUploader(httpConfig(`${server.url}?credentialsEnv=COLLECTOR`, { COLLECTOR_TOKEN: 't0ken' }), stubFetch())
				.upload({ key: 'room/c.jsonl', sourcePath, contentType: 'application/x-ndjson' });
		} finally {
			await server.close();
		}

		expect(server.received).toHaveLength(1);
		expect(server.received[0]).toMatchObject({ url: '/s/room/c.jsonl', body: '{"n":1}\n' });
		expect(server.received[0].headers).toMatchObject({ 'content-type': 'application/x-ndjson', 'content-length': '8', authorization: 'Bearer t0ken' });
	});

	test('streams a staged file, opened again for a retry, and gives up on a 4xx', async () => {
		const server = await collector(503, 200, 400);
		const dir = await mkdtemp(join(tmpdir(), 'http-uploader-'));
		const sourcePath = join(dir, 'client.jsonl');
		const text = '{"n":1}\n'.repeat(100_000);
		const uploader = new HttpUploader(httpConfig(`${server.url}?maxAttempts=3`), stubFetch());

		await writeFile(sourcePath, text);

		try {
			await uploader.upload({ key: 'room/c.jsonl', sourcePath, contentType: 'application/x-ndjson' });
			expect(server.received.map(({ body }) => body.length)).toEqual([ text.length, text.length ]);

			await expect(uploader.upload({ key: 'room/d.jsonl', sourcePath, contentType: 'application/x-ndjson' })).rejects.toThrow(/400/);
			expect(server.received).toHaveLength(3);
		} finally {
			await server.close();
		}
	});

	test('treats a refused connection like a network failure: tries again, then fails', async () => {
		const server = await collector();
		const dir = await mkdtemp(join(tmpdir(), 'http-uploader-'));
		const sourcePath = join(dir, 'client.jsonl');

		await writeFile(sourcePath, 'x');
		await server.close();

		await expect(new HttpUploader(httpConfig(`${server.url}?maxAttempts=2`), stubFetch())
			.upload({ key: 'k', sourcePath, contentType: 'application/x-ndjson' })).rejects.toThrow(/ECONNREFUSED/);
	});

	describe('a collector that answers before it has read the body', () => {
		/**
		 * A collector that answers `status` as soon as a request starts, without reading the body
		 * (as when it refuses the token or the size), and then closes the connection: `end`
		 * closes it once the answer is out, `reset` drops it while the answer is still coming.
		 */
		const earlyAnswer = async (status: number, close: 'end' | 'reset') => {
			const requests: string[] = [];
			const server = createServer((request, response) => {
				requests.push(request.url ?? '');
				response.writeHead(status, { 'connection': 'close', 'content-length': '64' });

				if (close === 'end') {
					response.end('x'.repeat(64), () => request.socket.end());
				} else {
					// Long enough for the answer's headers to be read; the upload waits on the full socket.
					response.write('refused', () => setTimeout(() => request.socket.destroy(), 100));
				}
			});

			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

			const dir = await mkdtemp(join(tmpdir(), 'http-uploader-early-'));
			const sourcePath = join(dir, 'client.jsonl');

			// Large enough that the upload is still sending when the answer comes.
			await writeFile(sourcePath, Buffer.alloc(32 * 1024 * 1024, 'x'));

			return {
				url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/s`,
				sourcePath,
				requests,
				close: async () => {
					await new Promise<void>((resolve) => server.close(() => resolve()));
					await rm(dir, { recursive: true, force: true });
				},
			};
		};

		test.each([
			[ 401, 'end' ], [ 413, 'end' ], [ 401, 'reset' ], [ 413, 'reset' ],
		] as const)('fails on %d without trying again, connection closed with %s', async (status, close) => {
			const server = await earlyAnswer(status, close);

			try {
				await expect(new HttpUploader(httpConfig(`${server.url}?maxAttempts=3`), stubFetch())
					.upload({ key: 'k', sourcePath: server.sourcePath, contentType: 'application/x-ndjson' }))
					.rejects.toThrow(new RegExp(`failed with ${status}`));
				expect(server.requests).toHaveLength(1);
			} finally {
				await server.close();
			}
		});

		test('tries a 503 again, connection dropped while the answer is coming', async () => {
			const server = await earlyAnswer(503, 'reset');

			try {
				await expect(new HttpUploader(httpConfig(`${server.url}?maxAttempts=2`), stubFetch())
					.upload({ key: 'k', sourcePath: server.sourcePath, contentType: 'application/x-ndjson' }))
					.rejects.toThrow(/failed with 503/);
				expect(server.requests).toHaveLength(2);
			} finally {
				await server.close();
			}
		});

		test('does not take an early 200 for an upload, connection dropped before the file is sent', async () => {
			const server = await earlyAnswer(200, 'reset');

			try {
				await expect(new HttpUploader(httpConfig(`${server.url}?maxAttempts=2`), stubFetch())
					.upload({ key: 'k', sourcePath: server.sourcePath, contentType: 'application/x-ndjson' }))
					.rejects.toThrow(/ECONNRESET/);
				expect(server.requests).toHaveLength(2);
			} finally {
				await server.close();
			}
		});
	});

	test('does not delete the source file after successful upload (cleanup is ObserverService-owned)', async () => {
		const server = await collector();
		const dir = await mkdtemp(join(tmpdir(), 'http-uploader-delete-'));
		const sourcePath = join(dir, 'client.jsonl');

		await writeFile(sourcePath, '{"n":1}\n');

		const uploader = new HttpUploader(httpConfig(`${server.url}?deleteAfterUpload=true`), stubFetch());

		try {
			await uploader.upload({ key: 'room/call/client.jsonl', sourcePath, contentType: 'application/x-ndjson' });
		} finally {
			await server.close();
		}

		await expect(access(sourcePath)).resolves.toBeUndefined();
	});
});

describe('Uploader contract', () => {
	test('rejects when neither body nor sourcePath is given', async () => {
		const { client } = stubClient();
		const impl = stubFetch({});

		await expect(new S3Uploader(s3Config('s3://samples'), client)
			.upload({ key: 'k', contentType: 'application/json' })).rejects.toThrow(/neither body nor sourcePath/);
		await expect(new HttpUploader(httpConfig('https://collector/s'), impl)
			.upload({ key: 'k', contentType: 'application/json' })).rejects.toThrow(/neither body nor sourcePath/);
	});

	test('sourcePath takes precedence over body', async () => {
		const { send, client } = stubClient();
		const dir = await mkdtemp(join(tmpdir(), 'precedence-'));
		const sourcePath = join(dir, 'from-disk.jsonl');

		await writeFile(sourcePath, 'from-disk');

		await new S3Uploader(s3Config('s3://samples'), client)
			.upload({ key: 'k', body: 'from-memory', sourcePath, contentType: 'application/json' });

		expect(String(sentBody(send))).toBe('from-disk');
	});

	test('S3Uploader counts completed and failed uploads', async () => {
		const { send, client } = stubClient();
		const uploader = new S3Uploader(s3Config('s3://samples'), client);

		expect(uploader.stats).toEqual({ ongoingUploads: 0, completedUploads: 0, failedUploads: 0 });

		await uploader.upload({ key: 'a', body: 'x', contentType: 'application/json' });

		expect(uploader.stats).toEqual({ ongoingUploads: 0, completedUploads: 1, failedUploads: 0 });

		send.mockRejectedValueOnce(new Error('boom'));
		await expect(uploader.upload({ key: 'b', body: 'x', contentType: 'application/json' })).rejects.toThrow('boom');

		expect(uploader.stats).toEqual({ ongoingUploads: 0, completedUploads: 1, failedUploads: 1 });
	});

	test('HttpUploader counts a retried upload once', async () => {
		const impl = stubFetch({ ok: false, status: 503, statusText: 'Service Unavailable' }, {});
		const uploader = new HttpUploader(httpConfig('https://collector/s?maxAttempts=3'), impl);

		await uploader.upload({ key: 'k', body: 'x', contentType: 'application/json' });

		expect(impl).toHaveBeenCalledTimes(2);
		expect(uploader.stats).toEqual({ ongoingUploads: 0, completedUploads: 1, failedUploads: 0 });
	});

	test('ongoingUploads tracks work in flight', async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const impl = jest.fn().mockImplementation(async () => {
			await gate;

			return { ok: true, status: 200, statusText: 'OK' } as Response;
		}) as unknown as jest.MockedFunction<typeof fetch>;
		const uploader = new HttpUploader(httpConfig('https://collector/s'), impl);
		const inFlight = uploader.upload({ key: 'k', body: 'x', contentType: 'application/json' });

		await Promise.resolve();
		expect(uploader.stats.ongoingUploads).toBe(1);

		release();
		await inFlight;

		expect(uploader.stats).toEqual({ ongoingUploads: 0, completedUploads: 1, failedUploads: 0 });
	});
});

describe('createUploader - credential resolution failures', () => {
	test('returns undefined when the s3 credential variables are missing', () => {
		expect(createUploader('s3://bucket?credentialsEnv=NOPE')).toBeUndefined();
	});

	test('returns undefined when the http token variable is missing', () => {
		expect(createUploader('https://collector/s?credentialsEnv=NOPE')).toBeUndefined();
	});
});

describe('S3Uploader - client configuration', () => {
	// The AWS SDK is imported on first upload, so the client does not exist until
	// `ensureSdk()` has run. These tests force that load rather than uploading.
	const clientOf = async (uploader: S3Uploader): Promise<S3Client> => {
		await (uploader as unknown as { ensureSdk(): Promise<unknown> }).ensureSdk();

		return (uploader as unknown as { client: S3Client }).client;
	};

	test('applies region and path style from the URI', async () => {
		const uploader = new S3Uploader(s3Config('s3://bucket?endpoint=http://minio:9000&region=eu-north-1'));
		const { config } = await clientOf(uploader);

		expect(await config.region()).toBe('eu-north-1');
		expect(config.forcePathStyle).toBe(true);
	});

	test('leaves path style off for a plain AWS target', async () => {
		const client = await clientOf(new S3Uploader(s3Config('s3://bucket?region=eu-west-1')));

		expect(client.config.forcePathStyle).toBe(false);
	});

	test('does not build a client before the first upload', () => {
		const uploader = new S3Uploader(s3Config('s3://bucket'));

		expect((uploader as unknown as { client?: S3Client }).client).toBeUndefined();
	});
});

describe('S3Uploader - payload types', () => {
	test('passes a Buffer body through unchanged', async () => {
		const { send, client } = stubClient();
		const body = Buffer.from('binary-ish');

		await new S3Uploader(s3Config('s3://samples'), client)
			.upload({ key: 'k', body, contentType: 'application/octet-stream' });

		expect(lastCommand(send).input.Body).toBe(body);
	});

	test('passes a Uint8Array body through unchanged', async () => {
		const { send, client } = stubClient();
		const body = new Uint8Array([ 1, 2, 3 ]);

		await new S3Uploader(s3Config('s3://samples'), client)
			.upload({ key: 'k', body, contentType: 'application/octet-stream' });

		expect(lastCommand(send).input.Body).toBe(body);
	});
});

describe('HttpUploader - retry policy', () => {
	test('retries a 429', async () => {
		const impl = stubFetch({ ok: false, status: 429, statusText: 'Too Many Requests' }, {});

		await new HttpUploader(httpConfig('https://collector/s?maxAttempts=2'), impl)
			.upload({ key: 'k', body: 'x', contentType: 'application/json' });

		expect(impl).toHaveBeenCalledTimes(2);
	});

	test('defaults to three attempts when maxAttempts is absent', async () => {
		const failure = { ok: false, status: 500, statusText: 'Server Error' };
		const impl = stubFetch(failure, failure, failure);

		await expect(new HttpUploader(httpConfig('https://collector/s'), impl)
			.upload({ key: 'k', body: 'x', contentType: 'application/json' })).rejects.toThrow(/500/);

		expect(impl).toHaveBeenCalledTimes(3);
	});

	test('counts one failed upload after exhausting attempts', async () => {
		const failure = { ok: false, status: 500, statusText: 'Server Error' };
		const impl = stubFetch(failure, failure);
		const uploader = new HttpUploader(httpConfig('https://collector/s?maxAttempts=2'), impl);

		await expect(uploader.upload({ key: 'k', body: 'x', contentType: 'application/json' })).rejects.toThrow();

		expect(uploader.stats).toEqual({ ongoingUploads: 0, completedUploads: 0, failedUploads: 1 });
	});

	test('backs off between attempts rather than hammering', async () => {
		const failure = { ok: false, status: 500, statusText: 'Server Error' };
		const impl = stubFetch(failure, failure, failure);
		const started = Date.now();

		await expect(new HttpUploader(httpConfig('https://collector/s?maxAttempts=3'), impl)
			.upload({ key: 'k', body: 'x', contentType: 'application/json' })).rejects.toThrow();

		// 100ms before the second attempt, 200ms before the third.
		expect(Date.now() - started).toBeGreaterThanOrEqual(250);
	});

	test('does not sleep before failing on a non-retriable status', async () => {
		const impl = stubFetch({ ok: false, status: 403, statusText: 'Forbidden' });
		const started = Date.now();

		await expect(new HttpUploader(httpConfig('https://collector/s?maxAttempts=3'), impl)
			.upload({ key: 'k', body: 'x', contentType: 'application/json' })).rejects.toThrow(/403/);

		expect(Date.now() - started).toBeLessThan(100);
	});
});

describe('HttpUploader - request shape', () => {
	test('passes an abort signal so a hung collector cannot stall uploads', async () => {
		const impl = stubFetch({});

		await new HttpUploader(httpConfig('https://collector/s'), impl)
			.upload({ key: 'k', body: 'x', contentType: 'application/json' });

		expect(impl.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
	});

	test('drops empty key segments instead of producing double slashes', async () => {
		const impl = stubFetch({});

		await new HttpUploader(httpConfig('https://collector/s'), impl)
			.upload({ key: '/room//call/c.jsonl', body: 'x', contentType: 'application/json' });

		expect(impl.mock.calls[0][0]).toBe('https://collector/s/room/call/c.jsonl');
	});
});

/*
 * Nothing here reads a response body, and undici holds the connection until one
 * is read or cancelled — so an unread body costs connection reuse and, under
 * retry, leaks. Every attempt has to release its own.
 */
describe('HttpUploader - response bodies', () => {
	const bodyStub = () => {
		const cancel = jest.fn().mockResolvedValue(undefined);

		return { cancel, body: { cancel } as unknown as NonNullable<Response['body']> };
	};

	test('cancels the body of a successful response', async () => {
		const { cancel, body } = bodyStub();
		const impl = stubFetch({ body });

		await new HttpUploader(httpConfig('https://collector/s'), impl)
			.upload({ key: 'k', body: 'x', contentType: 'application/json' });

		expect(cancel).toHaveBeenCalledTimes(1);
	});

	test('cancels the body of every attempt, not just the last', async () => {
		const first = bodyStub();
		const second = bodyStub();
		const impl = stubFetch(
			{ ok: false, status: 503, statusText: 'Service Unavailable', body: first.body },
			{ body: second.body },
		);

		await new HttpUploader(httpConfig('https://collector/s?maxAttempts=2'), impl)
			.upload({ key: 'k', body: 'x', contentType: 'application/json' });

		expect(first.cancel).toHaveBeenCalledTimes(1);
		expect(second.cancel).toHaveBeenCalledTimes(1);
	});

	test('cancels the body before giving up on a non-retriable status', async () => {
		const { cancel, body } = bodyStub();
		const impl = stubFetch({ ok: false, status: 400, statusText: 'Bad Request', body });

		await expect(new HttpUploader(httpConfig('https://collector/s'), impl)
			.upload({ key: 'k', body: 'x', contentType: 'application/json' })).rejects.toThrow(/400/);

		expect(cancel).toHaveBeenCalledTimes(1);
	});

	test('does not fail the upload when the body refuses to cancel', async () => {
		const body = { cancel: jest.fn().mockRejectedValue(new Error('locked')) } as unknown as NonNullable<Response['body']>;

		await expect(new HttpUploader(httpConfig('https://collector/s'), stubFetch({ body }))
			.upload({ key: 'k', body: 'x', contentType: 'application/json' })).resolves.toBeUndefined();
	});

	test('tolerates a response with no body at all', async () => {
		const impl = stubFetch({ body: null });

		await expect(new HttpUploader(httpConfig('https://collector/s'), impl)
			.upload({ key: 'k', body: 'x', contentType: 'application/json' })).resolves.toBeUndefined();
	});
});

describe('deleteAfterUpload wiring', () => {
	test('reaches the uploader from the URI', () => {
		expect(new S3Uploader(s3Config('s3://samples?deleteAfterUpload=true')).deleteAfterUpload).toBe(true);
		expect(new HttpUploader(httpConfig('https://collector/s?deleteAfterUpload=true')).deleteAfterUpload).toBe(true);
	});

	test('defaults to true when the URI is silent', () => {
		expect(new S3Uploader(s3Config('s3://samples')).deleteAfterUpload).toBe(true);
		expect(new HttpUploader(httpConfig('https://collector/s')).deleteAfterUpload).toBe(true);
	});

	test('honours an explicit false', () => {
		expect(new S3Uploader(s3Config('s3://samples?deleteAfterUpload=false')).deleteAfterUpload).toBe(false);
		expect(new HttpUploader(httpConfig('https://collector/s?deleteAfterUpload=false')).deleteAfterUpload).toBe(false);
	});

	test('survives createUploader', () => {
		expect(createUploader('s3://samples?deleteAfterUpload=true')?.deleteAfterUpload).toBe(true);
		expect(createUploader('https://collector/s?deleteAfterUpload=true')?.deleteAfterUpload).toBe(true);
		expect(createUploader('s3://samples')?.deleteAfterUpload).toBe(true);
		expect(createUploader('s3://samples?deleteAfterUpload=false')?.deleteAfterUpload).toBe(false);
	});
});

describe('Uploader stats - isolation and concurrency', () => {
	test('each uploader keeps its own counters', async () => {
		const first = new S3Uploader(s3Config('s3://samples'), stubClient().client);
		const second = new S3Uploader(s3Config('s3://samples'), stubClient().client);

		await first.upload({ key: 'k', body: 'x', contentType: 'application/json' });

		expect(first.stats.completedUploads).toBe(1);
		expect(second.stats.completedUploads).toBe(0);
	});

	test('ongoingUploads counts concurrent uploads', async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const send = jest.fn().mockImplementation(async () => {
			await gate;

			return {};
		});
		const uploader = new S3Uploader(s3Config('s3://samples'), { send } as unknown as S3Client);
		const inFlight = [
			uploader.upload({ key: 'a', body: 'x', contentType: 'application/json' }),
			uploader.upload({ key: 'b', body: 'x', contentType: 'application/json' }),
		];

		await Promise.resolve();
		expect(uploader.stats.ongoingUploads).toBe(2);

		release();
		await Promise.all(inFlight);

		expect(uploader.stats).toEqual({ ongoingUploads: 0, completedUploads: 2, failedUploads: 0 });
	});
});
