import { EventEmitter } from 'events';
import { createWriteStream, WriteStream } from 'fs';
import { join } from 'path';
import { ClientSample, ClientSampleSink } from '@observertc/observer-js';

/** One finished part of a client's samples, ready to be uploaded. */
export interface SamplePart {

	/** The staged file: `<callId>__<clientId>__<startedAt>.jsonl`. */
	path: string;

	/** When the part began, in ms; it names the part in storage: `<clientId>~<startedAt>.jsonl`. */
	startedAt: number;
}

export interface PartedJsonlSinkOptions {
	directory: string;
	callId: string;
	clientId: string;

	/** Start a new part when the current one is this old. */
	partMs: number;

	/** For tests. */
	now?: () => number;
}

/**
 * How long a new part waits once two in a row have failed. Without it a full
 * disk gets a file for every sample of every client.
 */
export const RETRY_AFTER_FAILURES_MS = 60 * 1000;

/**
 * A client's samples as JSONL files of at most `partMs` each, instead of one
 * file for the whole session.
 *
 * With one file, a client's samples reach storage only when the client
 * leaves: a meeting is invisible while it runs, and a tab left open all day
 * keeps its whole file on the media node's disk. With parts, each finished
 * part is uploaded and removed, so the dashboard is at most one part behind
 * and the node keeps at most one part per client.
 *
 * Each part is a file of its own, named like any staged file, so a part left
 * behind by a crash is found and uploaded at the next start. Each part begins
 * with a whole sample, and every sample carries the tenant and room the room
 * server gave (see `addDataConsumer`), which is what that upload reads.
 *
 * Calls the `onPart` listeners for each finished part, then emits `close` once
 * the last one is.
 */
export class PartedJsonlSink extends ClientSampleSink {
	private readonly options: PartedJsonlSinkOptions;
	// The library's sink events are typed; parts are ours.
	private readonly parts = new EventEmitter();
	private stream?: WriteStream;
	private current?: SamplePart;
	private lines = 0;
	private lastStart = 0;
	private pending = 0;
	private ended = false;

	// Failed parts since the last write that went through.
	private failures = 0;
	private failedAt = 0;

	public constructor(options: PartedJsonlSinkOptions) {
		super();
		this.options = options;
	}

	/** Called once for each finished part, the last one included. */
	// eslint-disable-next-line no-unused-vars
	public onPart(listener: (part: SamplePart) => void): void {
		this.parts.on('part', listener);
	}

	public write(sample: ClientSample): boolean {
		if (this.ended) return false;

		const now = this.now();
		const stream = this.stream;
		const open = stream !== undefined && !stream.destroyed;

		if (!open && this.waitsAfterFailures(now)) return false;

		// A part is cut between samples only, and never left empty. A part whose
		// file failed (a full disk) is over: the next sample starts a new one.
		if (!open || (this.lines > 0 && now - (this.current?.startedAt ?? now) >= this.options.partMs)) {
			this.startPart(now);
		}

		this.lines++;

		return this.stream!.write(`${JSON.stringify(sample)}\n`, (error) => {
			if (!error) this.failures = 0;
		});
	}

	public end(): void {
		if (this.ended) return;

		this.ended = true;

		const stream = this.stream;

		this.stream = undefined;
		this.current = undefined;

		if (stream && !stream.destroyed) stream.end();
		// Nothing open: close now, or when the last part still finishing has.
		else if (this.pending === 0) setImmediate(() => this.emit('close'));
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	private waitsAfterFailures(now: number): boolean {
		const since = now - this.failedAt;

		// A clock set back must not hold the samples off for longer.
		return this.failures > 1 && since >= 0 && since < RETRY_AFTER_FAILURES_MS;
	}

	private startPart(now: number): void {
		const previous = this.stream;

		if (previous && !previous.destroyed) previous.end();

		// Two parts of one client never share a start, so they never share a name.
		const startedAt = Math.max(now, this.lastStart + 1);
		const path = join(this.options.directory, `${this.options.callId}__${this.options.clientId}__${startedAt}.jsonl`);
		const stream = createWriteStream(path, { flags: 'a' });
		const part = { path, startedAt };

		this.pending++;

		// Whatever ends the stream, an end or a failure, the part is reported:
		// what reached the file is uploaded, and the sink can close.
		stream.once('close', () => {
			if (this.stream === stream) {
				this.stream = undefined;
				this.current = undefined;
			}

			this.parts.emit('part', part);
			this.pending--;

			if (this.ended && this.pending === 0) {
				this.emit('finish');
				this.emit('close');
			}
		});
		stream.on('error', (error) => {
			this.failures++;
			this.failedAt = this.now();
			this.emit('error', error);
		});
		stream.on('drain', () => this.emit('drain'));

		this.lastStart = startedAt;
		this.stream = stream;
		this.current = part;
		this.lines = 0;
	}
}
