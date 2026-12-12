# Verified staged promotion

[Français](./TRANSFERS.fr.md)

`ftp_upload`, `ftp_deploy` and `ftp_download` verify each file before promoting
it to its requested destination. Tool names and success fields remain unchanged.
This guide covers these three base tools. The optional durable deployment tools
use a separate plan/apply/status/rollback workflow; see the
[security model](./SECURITY-MODEL.md) and [workflow model](./WORKFLOW-MODEL.md).

## Upload and deployment

While holding the process-wide endpoint mutation lock, the server hashes the
local source with SHA256, uploads it to an unpredictable sibling named
`.ftp-mcp-<random>.tmp`, then reads that temporary file back. Its actual byte
count and SHA256 must match the source expectation before one rename promotes it
to the final path. Zero-byte files follow the same process.

If upload, verification or rename fails, the server never deletes the final
destination to make promotion succeed and never falls back to a direct overwrite.
It attempts to delete only its own temporary file. A cleanup failure preserves
the original diagnostic and adds a bounded warning that a temporary may remain.
Ordinary deployment failures retain the existing partial-result behavior;
cancellation or expiration stops subsequent stages and files.

FTP and standard SFTP rename behavior depends on the server and filesystem.
Replacement of an existing destination may be rejected. This feature does not
require the SFTP POSIX rename extension, promise universal atomic replacement,
or make a multi-file deployment atomic.

## Pipelined SFTP uploads

Set `"sftpPipelining": true` on an SFTP server to overlap writes to one
temporary file when the expected size is at least 256 KiB. Smaller files
and the default setting (`false`) use sequential writes. Omit this option
for FTP and FTPS.

The window starts at one write and grows after acknowledgements to at most
four 16 KiB blocks at distinct offsets. That limits the extra queued payload
to 64 KiB per upload, excluding stream and SSH buffers. A failed write stops
new dispatches. Outstanding writes settle before the handle is closed, with
no automatic replay. SHA256 readback and promotion still run in sequence.

Test on a non-production destination first. The extra requests can help on
high-latency links but can slow down fast links or exceed a server's limits.

After `npm ci --ignore-scripts` in a source checkout, compare the two modes
without using your server configuration.

```sh
node scripts/benchmark-pipeline.mjs --write-delay-ms 0
node scripts/benchmark-pipeline.mjs --write-delay-ms 5
```

The local SFTP fixture delays only WRITE acknowledgements by the requested
0–100 ms. Actual timer delays vary by platform. Each run transfers a 1 MiB
file without compression. Timing includes hashing, upload, readback and
rename, excluding connection setup. The benchmark checks the final bytes
and emits JSON with six samples per mode and their medians after one warm-up
pair, alternating the order. The delay models a single part of network latency.

## Download

The server holds the lock for the canonical local destination across remote
servers and configured path aliases. It first reads a bounded remote SHA256
expectation, then downloads to an exclusive, unpredictable sibling temporary.
The actual downloaded bytes are bounded and their SHA256 must match. The
temporary is synchronized to disk and closed before promotion.

Containment, destination identity and overwrite policy are checked again before
promotion. With `overwrite:false` (the default), a same-directory hard link
creates the destination only if it is still absent, then the owned temporary is
unlinked. If another file appears, it is preserved. Filesystems that cannot
create hard links fail closed; there is no check-then-rename fallback.
With `overwrite:true`, a same-directory rename promotes the complete temporary.
Failures before promotion preserve the existing destination. A failed temporary
unlink after a successful hard-link promotion returns success with a cleanup
warning, because the requested complete file already exists.

The basename pattern `.ftp-mcp-*.tmp` is reserved and always excluded from
`ftp_deploy`, at the source root and in subdirectories, including when an
explicit `include` pattern matches it. This prevents this tool's deployment
selection from uploading a concurrent download's partial temporary.

## Configured limits

These optional fields belong to each server in the configuration file. Tool
arguments cannot override them.

| Field | Default | Maximum |
| --- | ---: | ---: |
| `maxTransferBytes` | 268435456 (256 MiB per file) | 1099511627776 (1 TiB) |
| `maxDeployFiles` | 10000 selected files | 100000 |
| `maxDeployBytes` | 1073741824 (1 GiB per deployment) | 1099511627776 (1 TiB) |

Values must be positive safe integers. Zero-byte files are accepted within a
positive limit. Known oversized uploads and deployments exceeding selected
file count, individual file size or total bytes are rejected before connecting.
Streaming checks count actual bytes, including hash readback and downloads;
declared file sizes alone cannot bypass a limit. Deployment checks also enforce
the cumulative source-byte budget as files are processed.
Each upload and its readback are additionally capped at the source's hashed
size, including zero. Failed attempts retain their reservation in the deployment
byte budget, so a growing source cannot send unbudgeted extra bytes.

## Limits of the guarantee

SFTP staging first creates an exclusive empty temporary with the server's
normal effective permissions, records those bits, then sets and verifies 0600
before writing source content. Before promotion it restores the existing
regular destination's permission bits (0777), or the recorded server mode for
a new destination. A required stat or chmod failure prevents promotion.
Downloads likewise copy an existing destination's 0777 bits to the local
temporary before synchronization; new local files keep the 0600 creation mode.
On Windows, native filesystem permission semantics apply.

FTP/FTPS has no portable permission-preservation mechanism here. Replacing an
existing remote file can change its permissions to the server's creation
defaults, including executable or private-file permissions. Configure the
remote account, umask and ACL policy appropriately before using staged FTP
replacement. Content verification does not preserve ownership, ACLs, extended
attributes, timestamps, hard-link relationships or special permission bits.

Readback verification adds network traffic and latency. A successful transfer
verifies one complete file's content; it is not a performance optimization or a
site transaction. The legacy single-transfer path has no durable journal,
automatic rollback or retry of an uncertain mutation. The separately configured
durable deployment workflow journals its own plan/apply/rollback state.

Cancellation and deadlines stop later stages and close the transport. They do
not undo a promotion already accepted by the server, and an interrupted rename
can have an uncertain outcome. Temporary files may remain after interruption;
inspect the destination and temporary files before retrying. A noncooperative
operation retains its process lock until it actually settles.
An SFTP connection pins its initial canonical root. A known root change causes
`TARGET_CHANGED`; verification, promotion and cleanup refuse to rebase an
owned temporary onto the new root. The creation identity records the original
canonical root and path internally. Cleanup may therefore leave the owned
temporary under the old root for manual inspection instead of risking an
unrelated file under the new root.

Without `stateDir`, mutation locks coordinate only one Node.js process. With
`stateDir`, legacy remote mutations also acquire a persistent lock derived from
the exact configured server alias before opening the adapter. This coordinates
cooperating processes sharing the same canonical `stateDir` and alias, including
durable apply/rollback calls. Different aliases or state directories and external
writers are not coordinated. `requirePlan:true` refuses legacy remote mutations.
Download destination locks remain process-local. Persistent locks left by a crash
require offline recovery; they are not stolen after a timeout. See the
[security model](./SECURITY-MODEL.md). Validation does not claim protection
against malicious same-OS-user path or source-file races.
Selected files and visited entries have separate quotas. Asynchronous local
scanning bounds entries and depth, and awaits directory close after cancellation.
The process admits at most 64 calls and retains their slots until actual worker
and cleanup settlement. See [resource limits](./RESOURCE-BOUNDS.md). These bounds
do not limit the underlying remote `list()` buffer, and the reserved basename
does not prevent another OS tool from reading a temporary.

Internally, SFTP keeps an exclusive handle through initial FSTAT, restrictive
FCHMOD, confirming FSTAT and bounded WRITE calls. Writes are sequential by
default. With pipelining, pending writes settle before CLOSE. CLOSE remains
awaited on failure or cancellation. Promotion reads existing mode bits via
the adapter's private `safePath` result. The initial temporary mode travels
only between adapter and transfer helper. The legacy transfer helper does not
persist these details in a rollback journal. Durable tools use their separate
plan and journal contracts.
