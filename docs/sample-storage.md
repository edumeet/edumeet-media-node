# ObserveRTC sample storage

When `--samplesStorePath` is set, the media node collects [observertc](https://github.com/ObserveRTC)
`ClientSample` payloads from the `observertc-samples` data channel, correlates them with mediasoup's
own router samples, and writes per-client JSONL files. When an upload destination is also configured,
it uploads those files and sends call summaries and router samples directly from memory.

| Output | When it is produced | Content type |
| --- | --- | --- |
| Local file `<callId>__<clientId>__<created-ms>.jsonl`; uploaded with filename `<clientId>.jsonl` | A client's sample sink closes | `application/x-ndjson` |
| Uploaded `call-summary-<sfuId>.json` (not stored locally) | A call closes on this node and an uploader is configured | `application/json` |
| Uploaded `mediasoup-router-<routerId>.json` (not stored locally) | A router is removed and an uploader is configured | `application/json` |

The media node collects samples only when `--samplesStorePath` is set. Uploading also requires
`--samplesUploadUri`.

### Limits

Clients choose what they send on the samples channel, so the media node bounds it:

- **Bytes per channel:** each `observertc-samples` channel may send 64 KiB per second on average,
  with bursts of up to 1 MiB. A client in a small call sends about 3 KB per second (one sample every
  five seconds); calls with many tracks send more. A sample beyond the budget is dropped, before it
  is parsed. The first drop on a channel is logged as a warning.
- **Clients per channel:** a channel may report for 4 clients. Each client gets a file of its own,
  and an honest client names one, or two around its join. Samples for a fifth client are dropped.
- **Uploads:** at most 2 per-client files are uploaded at the same time; the others wait. A file is
  streamed from disk, never read into memory whole, so its size does not matter to the node's memory.
  With `compress=gzip`, the file is first written compressed next to the original, as
  `<file>.gz-upload`, and that copy is removed after the upload (or at the next start, if the node
  stopped during it): the staging area needs room for it.

The budget limits how fast the staging area can fill, not how full it gets: many clients over many
hours can still fill it. Give it a size limit of its own (a volume or a filesystem with a quota) rather
than the disk the rest of the host needs.

### Options

| Option | Purpose |
| --- | --- |
| `--samplesStorePath <path>` | Local directory for the per-client JSONL files. |
| `--samplesUploadUri <uri>` | Upload destination for all artifacts. |
| `--samplesPartMinutes <minutes>` | Cut each client's samples into parts of this length, each uploaded when it is finished. Off by default. See [Parts](#parts). |

| `samplesStorePath` | `samplesUploadUri` | Behaviour |
| --- | --- | --- |
| unset | unset | Samples are not collected. |
| set | unset | JSONL files are written locally and kept. |
| unset | set | Upload target is ignored, with a warning. |
| set | set | JSONL files are staged locally and uploaded; call summaries and router samples are uploaded too. |

**`--samplesStorePath` is required for uploading.** The observer only creates a file sink when it
has somewhere to write, and the uploader sends that file, so without a directory there is nothing
per-client to upload. An upload URI given without a store path is discarded with a warning.

The node does not invent a temporary directory for you. It cannot know what the host or pod can
spare, and a read-only root filesystem or an ephemeral-storage limit would turn that guess into a
crash or an eviction.

### Parts

Without `--samplesPartMinutes`, a client's samples are one file, uploaded when the client
leaves. A meeting is not visible in storage while it runs, and a client that stays for
hours keeps its whole file in the store path until then.

With `--samplesPartMinutes <minutes>` (5 to 1440), the node starts a new file for a client
whenever the current one is that old, between two samples. Each finished part is uploaded,
and with `deleteAfterUpload`, removed, while the client is still there. Storage is then at
most one part behind, and the store path holds at most one open part per client.

- Every part has a key of its own, from its start in ms: `<clientId>~<start>.jsonl`, the first
  part included. Read a client by listing `<clientId>.jsonl` and `<clientId>~*.jsonl` and
  joining them in the order of their start. The edumeet stats dashboard does this from
  [edumeet-stats-dashboard#13](https://github.com/edumeet/edumeet-stats-dashboard/pull/13) on.
  Deploy such a reader before turning parts on, or each part looks like a client of its own.
- Every part begins with a whole sample, and every sample carries the tenant and room, so a
  part left in the store path by a crash is uploaded at the next start under the right folder,
  as a part.
- Over S3, parts at different keys are not treated as duplicates merely because their sizes match. An
  object of the same size at the part's own key is assumed to be that part, uploaded before
  the file could be deleted; contents are not compared, so a different same-size object at that
  key can be mistaken for it. Nothing is sent and the file is removed if `deleteAfterUpload` is
  enabled. An object of another size there is not overwritten: the part checks starts up to 9 ms
  later for a same-size object or a free key. The same assumption applies to those checked keys.
- After a failed write (a full disk), the next sample starts a new part. When that one fails
  too, the node tries once a minute until a write goes through, and the samples in between are
  lost. A part that stayed empty is removed, not uploaded.

A short part costs more uploads and objects; a long one lags more. 5 to 15 minutes suits a
dashboard that people look at while a meeting runs.

A part whose upload failed stays in the store path and is retried at the next start only,
like a whole file. So the store path holds one part per client only while uploads work.

**Before turning parts off, or going back to an image without them, empty the store path**
(let the node upload what is there, then stop it). Without parts, the node takes an object
of the same size at `<clientId>.jsonl` for the file it is about to send, and could delete a
leftover part that was never uploaded.

### Retention

The media node does **not** implement retention. There is no age cap, no size cap, and no
background sweep.

- With an upload URI configured, `deleteAfterUpload` defaults to `true`, so the store path is a
  staging area: successfully uploaded per-client files are removed, while failed uploads remain
  for retry. There is no automatic cleanup for those failed files.
- Without an upload URI, files are written and left alone. Deciding what to keep is the storage
  layer's job — volume retention, a log-rotation sidecar, or bucket lifecycle rules. Point
  `--samplesStorePath` at a volume you are willing to let grow, and manage it there.

### deleteAfterUpload

Controls whether a staged local file is removed once it has been uploaded.

- **Defaults to `true`** whenever an upload URI is configured.
- Set `?deleteAfterUpload=false` to keep local copies as well.
- Deletion happens only after the upload **succeeds**, or when S3 reports an existing same-size
  object as already uploaded. A failed upload keeps the file.
- Kept files are eligible for another upload at each startup. S3 can skip an existing same-size
  object; HTTP posts the file again to the same key.
- Deletion applies to file-based artifacts, which today means the per-client JSONL sink files.
  Call summaries and router samples are generated in memory and never staged.
- Deletion errors are logged as warnings and never interrupt the node.

### samplesUploadUri formats

| Scheme | Target |
| --- | --- |
| `s3://`, or a bare bucket name | S3 or S3-compatible storage (MinIO, Ceph, ...). |
| `http://`, `https://` | HTTP collector, one POST per artifact. |

#### S3

```
s3://<bucket>[/<keyPrefix>][?<param>=<value>&...]
```

| Parameter | Default | Notes |
| --- | --- | --- |
| `endpoint` | AWS endpoint | Custom S3-compatible endpoint URL. Must be `http://` or `https://`, without embedded credentials, query string or fragment. |
| `region` | `AWS_REGION`, then `AWS_DEFAULT_REGION`, then `us-east-1` when an endpoint is set | Region passed to the SDK. |
| `pathStyle` | `true` when `endpoint` is set, otherwise `false` | Path-style vs virtual-host-style addressing. MinIO needs path-style. |
| `credentialsEnv` | none | Reads `<PREFIX>_ACCESS_KEY_ID` and `<PREFIX>_SECRET_ACCESS_KEY`, plus optional `<PREFIX>_SESSION_TOKEN`. |
| `maxAttempts` | SDK default | Maximum total requests, including the first; integer >= 1. |
| `deleteAfterUpload` | `true` | Delete the staged JSONL file after a successful upload. |
| `compress` | none | `gzip`: store client sample files and parts gzip-compressed, with `Content-Encoding: gzip` and their size before compression in `x-amz-meta-source-size`. Browsers undo the encoding by themselves; a reader that fetches through its own server must decode it (the stats dashboard does from [edumeet-stats-dashboard#14](https://github.com/edumeet/edumeet-stats-dashboard/pull/14)). Call summaries and router samples stay uncompressed. S3 only. Remove it before going back to an older image: one that does not know `compress` rejects the URI and turns uploads off, with only a warning in the log. |

#### HTTP

```
http[s]://<host>[:<port>][/<basePath>][?<param>=<value>&...]
```

| Parameter | Default | Notes |
| --- | --- | --- |
| `credentialsEnv` | none | Reads a bearer token from `<PREFIX>_TOKEN`. |
| `maxAttempts` | `3` | Maximum total requests, including the first; integer >= 1. |
| `deleteAfterUpload` | `true` | Delete the staged JSONL file after a successful upload. |

Unknown parameters are rejected per scheme, so a typo like `?regoin=eu-north-1` is reported rather
than silently ignored. A parameter given more than once is rejected too, since only one of the
values could apply. A URI fragment is rejected for the same reason: a fragment is never sent in
an HTTP request, so a base like `https://collector.example.com/observertc#prod` would quietly POST
to `/observertc` instead of where it appears to point.

### Credentials

**Credentials are never read from the URI.** `s3://key:secret@bucket`,
`https://user:pass@host`, and custom S3 endpoints containing `user:pass@host` are rejected
outright — a URI ends up in `ps` output, pod specs, shell history and logs.

Use `?credentialsEnv=<PREFIX>` to name environment variables instead:

| Target | Variables |
| --- | --- |
| S3 | `<PREFIX>_ACCESS_KEY_ID`, `<PREFIX>_SECRET_ACCESS_KEY`, optional `<PREFIX>_SESSION_TOKEN` |
| HTTP | `<PREFIX>_TOKEN`, sent as `Authorization: Bearer ...` |

Without `credentialsEnv`, S3 falls back to the AWS SDK default credential chain: IRSA, instance
roles, `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, `~/.aws/credentials`. On a properly annotated
Kubernetes service account you usually need no credential configuration at all.

At debug log level the resolved configuration is logged with credentials shown as a reference
(`env:MINIO_*`), never as a value.

### Object keys

Keys are identical across S3 and HTTP targets:

```
<tenantFqdn>/<roomId>/<callId>/<clientId>.jsonl
<tenantFqdn>/<roomId>/<callId>/call-summary-<sfuId>.json
<tenantFqdn>/<roomId>/<callId>/mediasoup-router-<routerId>.json
```

For S3, a `keyPrefix` from the URI path is prepended. For HTTP, the key is appended to the base
path, one POST per artifact. Below the tenant folder the layout is the one the ObserveRTC stats
dashboard reads, so a dashboard pointed at `<tenantFqdn>/` shows that tenant.

- `<tenantFqdn>` and `<roomId>` come from the room server, with the router request, when its
  `clientMonitoring.roomInfo` setting is on: the host name the room's first participant joined on,
  the same value the room server resolves the tenant from, and the room name, or the room session
  id when the room server is set to keep room names to itself. They replace whatever a sample
  says, so a client cannot choose its folder. Every tenant's data sits under a folder of its own,
  so it can be listed, given a lifecycle rule, or deleted on its own. A room server that sends
  neither files a call under `unknown-tenant/<callId>/<callId>/`.
- `<callId>` is the room session id the room server issues, a random UUID per room instance.
  It is also the `roomId` of the router the samples channel was produced on, and a sample naming
  any other call is dropped, so a client can only write into its own call.
- Every node that carried part of a call writes its own `call-summary-<sfuId>.json`; the
  dashboard merges them. `sfuId` defaults to the host name plus a random suffix.
- A client that rejoins the same call can have more than one file for the same key. Over S3 the
  node checks first and stores a different-size file as
  `<clientId>~<created ms>.jsonl` next to it. An existing object with the same size is treated as
  already uploaded; the node does not compare contents, so different same-size files can be
  mistaken for duplicates. HTTP targets are not checked and may be overwritten at the same key.

`tenantFqdn` and `roomId` are still validated before use, because the room server has the first
from the URL a client connected with and the second from a name people choose: each must match
`[A-Za-z0-9._-]{1,128}` and may not be `.` or `..`. Anything else falls back to `unknown-tenant`
or `unknown-room` and logs a warning. This keeps a crafted host or room name from polluting the
key space or escaping the configured HTTP base path.

### Failure behaviour

- A malformed `--samplesUploadUri` **does not stop the node**. It logs a warning naming the
  problem and starts with uploads disabled.
- `--samplesStorePath` passed without a value, or with a blank one, is treated the same way:
  sample storage is disabled with a warning, and any upload URI alongside it is discarded.
- Upload failures are logged and calls are unaffected. A per-client file whose upload failed
  stays in the store and is retried at the next start with uploads configured; a call summary or
  router sample is lost.
- HTTP makes up to `maxAttempts` total requests (three by default), retrying network errors, `429`
  and `5xx` with exponential backoff. A request with an in-memory body has a 30-second timeout; a
  per-client file is sent as a stream, and its request fails after 30 seconds without progress. Other
  `4xx` responses fail immediately, since retrying a rejected request will not help. A per-client file
  does not follow redirects: point the URI at the address that takes the upload.
- A collector may refuse a per-client file before it has read all of it (`401`, `413`); the media node
  then takes the refusal as given, also when the collector closes the connection while the file is
  still being sent. If the collector resets the connection before its answer has arrived, the media
  node sees only a network error and tries again. A collector that refuses early should send its
  answer and then read and discard the rest of the request, or close its side gracefully, as nginx does.
- S3 delegates retries of in-memory bodies to the AWS SDK. A per-client file is sent as a stream, which
  the SDK cannot send twice, so the media node retries it itself: up to `maxAttempts` attempts (three
  by default), on network errors, `429` and `5xx`, each from the start of the file. Every S3 request
  fails after 30 seconds without progress (10 seconds to connect), so a store that stops answering
  does not hold an upload forever. A streamed file goes out with `aws-chunked` encoding and a checksum,
  which the store must accept (tested with versitygw 1.11.0).

### Examples

Local storage only, no upload:

```bash
yarn start --ip <public-ip> \
  --samplesStorePath /var/lib/edumeet/samples
```

AWS S3, credentials from the instance role or IRSA:

```bash
yarn start --ip <public-ip> \
  --samplesStorePath /var/lib/edumeet/samples \
  --samplesUploadUri "s3://edumeet-samples/prod?region=eu-north-1"
```

MinIO inside the cluster, credentials from environment variables:

```bash
export MINIO_ACCESS_KEY_ID=...
export MINIO_SECRET_ACCESS_KEY=...

yarn start --ip <public-ip> \
  --samplesStorePath /var/lib/edumeet/samples \
  --samplesUploadUri "s3://samples/dev?endpoint=http://minio.minio-ns.svc.cluster.local:9000&credentialsEnv=MINIO"
```

Any other S3-compatible provider, addressed by its own endpoint:

```bash
export STORAGE_ACCESS_KEY_ID=...
export STORAGE_SECRET_ACCESS_KEY=...

yarn start --ip <public-ip> \
  --samplesStorePath /var/lib/edumeet/samples \
  --samplesUploadUri "s3://edumeet-samples?endpoint=https://<region>.example-storage.com&region=<region>&pathStyle=false&credentialsEnv=STORAGE"
```

`pathStyle` is the part that is easy to miss. It defaults to `true` whenever an endpoint is set,
which is what MinIO and Ceph want. Providers that serve virtual-host-style addresses need
`pathStyle=false`, and the SDK then addresses the bucket as `https://<bucket>.<endpoint-host>` —
so keep dots out of the bucket name, or a wildcard certificate will not match it. Set `region` to
whatever the provider expects; many tie it to the endpoint's location.

If uploads fail with `Unsupported header 'x-amz-checksum-crc32'`, the store does not accept the
checksums recent AWS SDK versions send by default. Set `AWS_REQUEST_CHECKSUM_CALCULATION=when_required`
in the environment; the SDK reads it directly, so nothing here changes.

HTTP collector with a bearer token, keeping local copies:

```bash
export COLLECTOR_TOKEN=...

yarn start --ip <public-ip> \
  --samplesStorePath /var/lib/edumeet/samples \
  --samplesUploadUri "https://collector.example.com/observertc?credentialsEnv=COLLECTOR&deleteAfterUpload=false"
```

When passing a URI through a shell or a Kubernetes manifest, quote it. An unquoted `&` between
query parameters is a shell control character and will truncate the value.
