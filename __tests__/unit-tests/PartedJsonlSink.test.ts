import { mkdtemp, readFile, readdir, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { ClientSample } from '@observertc/observer-js';
import { PartedJsonlSink, RETRY_AFTER_FAILURES_MS, SamplePart } from '../../src/PartedJsonlSink';
import { ObserverService } from '../../src/ObserverService';
import { Uploader, UploadOptions } from '../../src/uploader/Uploader';

const STAGED_FILE = /^([A-Za-z0-9._-]+?)__([A-Za-z0-9._-]+?)(?:__(\d+))?\.jsonl$/;

const sample = (n: number): ClientSample => ({
	callId: 'call-1',
	clientId: 'client-1',
	timestamp: n,
	attachments: { tenantFqdn: 'rooms.example.org', roomId: 'room-1' },
} as unknown as ClientSample);

const until = async (check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> => {
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		if (await check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}

	return false;
};

const exists = (path: string) => stat(path).then(() => true, () => false);

/** A sink on a clock the test moves. */
const clockedSink = async (partMs = 1000) => {
	const directory = await mkdtemp(join(tmpdir(), 'parted-sink-'));
	let now = 1_700_000_000_000;
	const sink = new PartedJsonlSink({ directory, callId: 'call-1', clientId: 'client-1', partMs, now: () => now });
	const parts: SamplePart[] = [];

	sink.onPart((part) => parts.push(part));

	return { directory, sink, parts, advance: (ms: number) => { now += ms; } };
};

/**
 * Storage that remembers what was uploaded, with sizes, as S3 does: `head`
 * answers for every object put before.
 */
const rememberingUploader = (stored: Record<string, number> = {}, deleteAfterUpload = true) => {
	const calls: UploadOptions[] = [];
	const uploader: Uploader = {
		deleteAfterUpload,
		upload: async (options: UploadOptions) => {
			calls.push(options);
			stored[options.key] = (await stat(options.sourcePath)).size;
		},
		head: async (key: string) => (key in stored ? { size: stored[key] } : undefined),
	};

	return { uploader, calls, stored };
};

describe('PartedJsonlSink', () => {
	test('cuts a new part when the current one is partMs old, between samples', async () => {
		const { sink, parts, advance } = await clockedSink(1000);

		sink.write(sample(1));
		advance(500);
		sink.write(sample(2));
		advance(600);
		sink.write(sample(3));
		sink.end();

		expect(await until(() => parts.length === 2)).toBe(true);

		// Parts that end close together may close in either order; their keys come from their starts.
		const [ first, second ] = [ ...parts ].sort((a, b) => a.startedAt - b.startedAt);

		expect((await readFile(first.path, 'utf8')).trim().split('\n')
			.map((l) => JSON.parse(l).timestamp)).toEqual([ 1, 2 ]);
		expect((await readFile(second.path, 'utf8')).trim().split('\n')
			.map((l) => JSON.parse(l).timestamp)).toEqual([ 3 ]);
		expect(second.startedAt - first.startedAt).toBe(1100);
	});

	test('every part is a staged file recovery recognises, named by its start', async () => {
		const { sink, parts, advance } = await clockedSink(1000);

		sink.write(sample(1));
		advance(1000);
		sink.write(sample(2));
		sink.end();

		expect(await until(() => parts.length === 2)).toBe(true);
		for (const part of parts) {
			const match = STAGED_FILE.exec(basename(part.path));

			expect(match?.slice(1)).toEqual([ 'call-1', 'client-1', String(part.startedAt) ]);
		}
	});

	test('every part starts with a whole sample that carries tenant and room', async () => {
		const { sink, parts, advance } = await clockedSink(1000);

		for (let n = 1; n <= 5; n++) {
			sink.write(sample(n));
			advance(400);
		}
		sink.end();

		// Samples at 0, 400, 800 | 1200, 1600.
		expect(await until(() => parts.length === 2)).toBe(true);
		for (const part of parts) {
			const first = JSON.parse((await readFile(part.path, 'utf8')).split('\n', 1)[0]);

			expect(first.attachments).toEqual({ tenantFqdn: 'rooms.example.org', roomId: 'room-1' });
		}
	});

	test('two parts never share a start, even when the clock does not move', async () => {
		// partMs 0 cuts at every sample, and the clock stands still.
		const directory = await mkdtemp(join(tmpdir(), 'parted-sink-'));
		const still = new PartedJsonlSink({ directory, callId: 'call-1', clientId: 'client-1', partMs: 0, now: () => 5 });
		const parts: SamplePart[] = [];

		still.onPart((part) => parts.push(part));
		still.write(sample(1));
		still.write(sample(2));
		still.end();

		expect(await until(() => parts.length === 2)).toBe(true);
		expect(parts.map((p) => p.startedAt).sort()).toEqual([ 5, 6 ]);
		expect(new Set(parts.map((p) => p.path)).size).toBe(2);
	});

	test('close comes after the last part, and a sink without samples just closes', async () => {
		const { sink, parts } = await clockedSink();
		const events: string[] = [];

		sink.onPart(() => events.push('part'));
		sink.on('close', () => events.push('close'));
		sink.write(sample(1));
		sink.end();

		expect(await until(() => events.includes('close'))).toBe(true);
		expect(events).toEqual([ 'part', 'close' ]);
		expect(parts).toHaveLength(1);

		const { sink: empty, directory } = await clockedSink();
		let closed = false;

		empty.on('close', () => { closed = true; });
		empty.end();

		expect(await until(() => closed)).toBe(true);
		expect(await readdir(directory)).toEqual([]);
	});

	test('a part whose file fails is still reported, the next sample starts a new part, and the sink closes', async () => {
		const { sink, parts, advance } = await clockedSink(60_000);
		const errors: Error[] = [];
		let closed = false;

		sink.on('error', (error) => errors.push(error));
		sink.on('close', () => { closed = true; });
		sink.write(sample(1));
		// The disk fills up while the part is open.
		// eslint-disable-next-line no-unused-vars
		(sink as unknown as { stream: { destroy: (e: Error) => void } }).stream.destroy(new Error('ENOSPC'));

		expect(await until(() => parts.length === 1)).toBe(true);
		expect(errors.map((e) => e.message)).toEqual([ 'ENOSPC' ]);

		advance(10);
		sink.write(sample(2));
		sink.end();

		expect(await until(() => closed)).toBe(true);
		expect(parts).toHaveLength(2);
		expect((await readFile(parts[1].path, 'utf8')).trim()).toBe(JSON.stringify(sample(2)));
	});

	/** Fail the open part, as a full disk does, and wait until it is reported. */
	const failPart = async (sink: PartedJsonlSink, parts: SamplePart[]) => {
		const reported = parts.length;

		// eslint-disable-next-line no-unused-vars
		(sink as unknown as { stream: { destroy: (e: Error) => void } }).stream.destroy(new Error('ENOSPC'));
		expect(await until(() => parts.length === reported + 1)).toBe(true);
	};

	/** Write one sample and wait until it is on disk. */
	const writeThrough = async (sink: PartedJsonlSink, n: number) => {
		expect(sink.write(sample(n))).toBe(true);

		const { path } = (sink as unknown as { current: SamplePart }).current;

		expect(await until(async () => (await exists(path)) && (await readFile(path, 'utf8')).includes(JSON.stringify(sample(n))))).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 20));
	};

	test('after two failed parts in a row, one attempt a minute', async () => {
		const { directory, sink, parts, advance } = await clockedSink(600_000);

		sink.on('error', () => undefined);
		sink.write(sample(1));
		await failPart(sink, parts);
		advance(10);
		sink.write(sample(2));
		await failPart(sink, parts);

		const files = (await readdir(directory)).length;

		for (let i = 0; i < 10; i++) {
			expect(sink.write(sample(3))).toBe(false);
			advance((RETRY_AFTER_FAILURES_MS / 10) - 1);
		}
		expect((await readdir(directory)).length).toBe(files);

		advance(10);
		sink.write(sample(4));
		await failPart(sink, parts);
		expect(sink.write(sample(5))).toBe(false);
		expect(parts).toHaveLength(3);

		advance(RETRY_AFTER_FAILURES_MS);
		await writeThrough(sink, 6);
		sink.end();
		expect(await until(() => parts.length === 4)).toBe(true);
	});

	test('a write that goes through ends the wait: the next failure is retried at once again', async () => {
		const { sink, parts, advance } = await clockedSink(600_000);

		sink.on('error', () => undefined);
		sink.write(sample(1));
		await failPart(sink, parts);
		await writeThrough(sink, 2);
		await failPart(sink, parts);
		advance(10);
		await writeThrough(sink, 3);
		sink.end();
		expect(await until(() => parts.length === 3)).toBe(true);
	});

	test('a clock set back does not prolong the wait', async () => {
		const { sink, parts, advance } = await clockedSink(600_000);

		sink.on('error', () => undefined);
		sink.write(sample(1));
		await failPart(sink, parts);
		advance(10);
		sink.write(sample(2));
		await failPart(sink, parts);
		expect(sink.write(sample(3))).toBe(false);

		advance(-3_600_000);
		await writeThrough(sink, 4);
		sink.end();
	});

	test('ending during the wait closes the sink', async () => {
		const { sink, parts, advance } = await clockedSink(600_000);
		let closed = false;

		sink.on('error', () => undefined);
		sink.on('close', () => { closed = true; });
		sink.write(sample(1));
		await failPart(sink, parts);
		advance(10);
		sink.write(sample(2));
		await failPart(sink, parts);
		sink.write(sample(3));
		sink.end();

		expect(await until(() => closed)).toBe(true);
		expect(parts).toHaveLength(2);
	});

	test('a store directory that does not exist: errors, parts reported, and the sink still closes', async () => {
		const directory = join(await mkdtemp(join(tmpdir(), 'parted-sink-')), 'missing');
		const sink = new PartedJsonlSink({ directory, callId: 'call-1', clientId: 'client-1', partMs: 60_000 });
		const parts: SamplePart[] = [];
		let errors = 0;
		let closed = false;

		sink.onPart((part) => parts.push(part));
		sink.on('error', () => { errors++; });
		sink.on('close', () => { closed = true; });
		sink.write(sample(1));
		sink.end();

		expect(await until(() => closed)).toBe(true);
		expect(errors).toBeGreaterThan(0);
		expect(parts).toHaveLength(1);
	});

	test('nothing is written after end', async () => {
		const { sink } = await clockedSink();

		sink.end();
		expect(sink.write(sample(1))).toBe(false);
	});
});

/** The service with parts on, a sink it created, and the scope the observer would hand over. */
const servicePartsFor = async (uploader: Uploader, partMinutes = 5) => {
	const directory = await mkdtemp(join(tmpdir(), 'observer-parts-'));
	const service = new ObserverService({ samplesStorePath: directory, uploader, samplesPartMinutes: partMinutes });
	let now = 1_700_000_000_000;
	const sink = new PartedJsonlSink({ directory, callId: 'call-1', clientId: 'client-1', partMs: service.options.partMs!, now: () => now });

	service.emit('client-sink-created', {
		sink,
		observedCall: { callId: 'call-1', appData: { tenantFqdn: 'rooms.example.org', roomId: 'room-1' } },
		observedClient: { clientId: 'client-1', attachments: {} },
	} as never);

	return { directory, service, sink, advance: (ms: number) => { now += ms; } };
};

describe('ObserverService - parts', () => {
	test('--samplesPartMinutes: minutes to ms, nonsense means one file per client', () => {
		expect(new ObserverService({ samplesStorePath: '/tmp/x', samplesPartMinutes: 5 }).options.partMs).toBe(300000);
		expect(new ObserverService({ samplesStorePath: '/tmp/x', samplesPartMinutes: '15' }).options.partMs).toBe(900000);
		for (const bad of [ 'x', 0, 0.5, 2, 4.9, -3, 2000, true, '' ]) {
			expect(new ObserverService({ samplesStorePath: '/tmp/x', samplesPartMinutes: bad }).options.partMs).toBeUndefined();
		}
		expect(new ObserverService({ samplesStorePath: '/tmp/x' }).options.partMs).toBeUndefined();
	});

	test('each finished part is uploaded under its own key, then removed', async () => {
		const { uploader, calls } = rememberingUploader();
		const { sink, advance } = await servicePartsFor(uploader);

		sink.write(sample(1));
		advance(300_000);
		sink.write(sample(2));

		// The first part is out while the client is still there.
		expect(await until(() => calls.length === 1)).toBe(true);
		expect(calls[0].key).toBe('rooms.example.org/room-1/call-1/client-1~1700000000000.jsonl');
		// Read by browsers only, so it may be stored compressed.
		expect(calls[0].compressible).toBe(true);
		expect(await until(async () => !(await exists(calls[0].sourcePath)))).toBe(true);

		sink.end();
		expect(await until(() => calls.length === 2)).toBe(true);
		expect(calls[1].key).toBe('rooms.example.org/room-1/call-1/client-1~1700000300000.jsonl');
	});

	test('two parts of the same size are both stored', async () => {
		const { uploader, calls, stored } = rememberingUploader();
		const { sink, advance } = await servicePartsFor(uploader);

		sink.write(sample(1));
		advance(300_000);
		sink.write(sample(2));
		sink.end();

		expect(await until(() => calls.length === 2)).toBe(true);

		const sizes = Object.values(stored);

		expect(sizes).toHaveLength(2);
		expect(sizes[0]).toBe(sizes[1]);
	});

	test('a part already at its key with the same size was uploaded before a restart: removed, not sent again', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'observer-parts-'));
		const staged = join(directory, 'call-1__client-1__1700000000000.jsonl');
		const line = `${JSON.stringify(sample(1))}\n`;

		await writeFile(staged, line);

		const { uploader, calls } = rememberingUploader({ 'rooms.example.org/room-1/call-1/client-1~1700000000000.jsonl': Buffer.byteLength(line) });

		await new ObserverService({ samplesStorePath: directory, uploader, samplesPartMinutes: 5 }).prepareStore();

		expect(calls).toHaveLength(0);
		expect(await exists(staged)).toBe(false);
	});

	test('a part left behind by a crash is uploaded at the next start, as a part', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'observer-parts-'));

		await writeFile(join(directory, 'call-1__client-1__1700000000000.jsonl'), `${JSON.stringify(sample(1))}\n`);

		const { uploader, calls } = rememberingUploader({ 'rooms.example.org/room-1/call-1/client-1.jsonl': 1 });

		await new ObserverService({ samplesStorePath: directory, uploader, samplesPartMinutes: 5 }).prepareStore();

		expect(calls.map((c) => c.key)).toEqual([ 'rooms.example.org/room-1/call-1/client-1~1700000000000.jsonl' ]);
	});

	test('another object of another size at a part\'s key is never overwritten', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'observer-parts-'));
		const staged = join(directory, 'call-1__client-1__1700000000000.jsonl');

		await writeFile(staged, `${JSON.stringify(sample(1))}\n`);

		const { uploader, calls } = rememberingUploader({ 'rooms.example.org/room-1/call-1/client-1~1700000000000.jsonl': 99999 });

		await new ObserverService({ samplesStorePath: directory, uploader, samplesPartMinutes: 5 }).prepareStore();

		expect(calls.map((c) => c.key)).toEqual([ 'rooms.example.org/room-1/call-1/client-1~1700000000001.jsonl' ]);
	});

	test('an empty part is removed and not uploaded, live and left over', async () => {
		const { uploader, calls } = rememberingUploader();
		const { directory, sink } = await servicePartsFor(uploader);
		const staged = join(directory, 'call-1__client-1__1700000000000.jsonl');

		sink.on('error', () => undefined);
		sink.write(sample(1));
		// Before the file is even open, so nothing reaches it.
		// eslint-disable-next-line no-unused-vars
		(sink as unknown as { stream: { destroy: (e: Error) => void } }).stream.destroy(new Error('ENOSPC'));
		await writeFile(staged, '');
		sink.end();

		expect(await until(async () => !await exists(staged))).toBe(true);
		expect(calls).toEqual([]);

		await writeFile(staged, '');
		await new ObserverService({ samplesStorePath: directory, uploader, samplesPartMinutes: 5 }).prepareStore();

		expect(await exists(staged)).toBe(false);
		expect(calls).toEqual([]);
	});

	test('a part whose upload failed stays for the next start', async () => {
		const { sink } = await servicePartsFor({
			deleteAfterUpload: true,
			upload: async () => { throw new Error('upload boom'); },
			head: async () => undefined,
		});
		const paths: string[] = [];

		sink.onPart((part) => paths.push(part.path));
		sink.write(sample(1));
		sink.end();

		expect(await until(() => paths.length === 1)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(await exists(paths[0])).toBe(true);
	});

	test('an object of the same size at a later start is this part too: not stored twice', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'observer-parts-'));
		const staged = join(directory, 'call-1__client-1__1700000000000.jsonl');
		const line = `${JSON.stringify(sample(1))}\n`;

		await writeFile(staged, line);

		const { uploader, calls } = rememberingUploader({
			'rooms.example.org/room-1/call-1/client-1~1700000000000.jsonl': 99999,
			'rooms.example.org/room-1/call-1/client-1~1700000000001.jsonl': Buffer.byteLength(line),
		});

		await new ObserverService({ samplesStorePath: directory, uploader, samplesPartMinutes: 5 }).prepareStore();

		expect(calls).toHaveLength(0);
		expect(await exists(staged)).toBe(false);
	});

	test('through the observer itself: a part while the client is there, the last when it goes', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'observer-parts-'));
		const { uploader, calls } = rememberingUploader();
		let now = Date.now();
		const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);

		try {
			const svc = new ObserverService({ samplesStorePath: directory, uploader, samplesPartMinutes: 5 });
			const live = (t: number) => ({
				callId: 'call-1',
				clientId: 'client-1',
				timestamp: t,
				peerConnections: [],
				attachments: { tenantFqdn: 'rooms.example.org', roomId: 'room-1' },
			});

			svc.accept(live(now) as never);
			now += 150_000;
			svc.accept(live(now) as never);
			now += 200_000;
			svc.accept(live(now) as never);

			expect(await until(() => calls.length === 1)).toBe(true);

			svc.close();

			expect(await until(() => calls.length === 2)).toBe(true);
			for (const { key } of calls) expect(key).toMatch(/\/call-1\/client-1~\d+\.jsonl$/);
			expect(new Set(calls.map((c) => c.key)).size).toBe(2);
			expect(await until(async () => (await readdir(directory)).length === 0)).toBe(true);
		} finally {
			clock.mockRestore();
		}
	});

	test('without parts, leftovers keep the old naming', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'observer-parts-'));

		await writeFile(join(directory, 'call-1__client-1__1700000000000.jsonl'), `${JSON.stringify(sample(1))}\n`);

		const { uploader, calls } = rememberingUploader();

		await new ObserverService({ samplesStorePath: directory, uploader }).prepareStore();

		expect(calls.map((c) => c.key)).toEqual([ 'rooms.example.org/room-1/call-1/client-1.jsonl' ]);
	});
});
