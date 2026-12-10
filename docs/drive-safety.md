# Drive-preparation safety core

`desktop-core/drive-safety.cjs` is the first piece of the USB preparation architecture. It is **logic only**: it reaches a drive solely through an injected adapter and contains no real device access. No OS adapter exists, nothing in the desktop ZIP calls it, and it is not vehicle qualification.

## What it enforces

| Risk | Behavior |
| --- | --- |
| Wrong or system/internal disk | A device is eligible only if it reports USB bus, removable, not internal, not system, not read-only, a stable id and serial, and a capacity within limits. Missing or unknown fields reject. Nothing is auto-selected. |
| Capacity | Rejects unknown, too-small (package size), or oversized (default 64 GiB) devices. |
| Confirmation | The user must supply a phrase containing the drive serial and size. Anything else leaves the drive untouched. |
| Identity change | The identity fingerprint (id, serial, vendor, model, size, bus) is rechecked twice before erasing and before every file write. |
| Approved manifest | Plans are frozen. `prepareDrive` copies the plan and the package bytes before its first await and requires the bytes to match the approved paths, sizes and SHA-256 in order; any mismatch is rejected before erasing. Only the snapshot is written and verified, so mutating the caller's objects mid-run has no effect. |
| Unsafe package paths | Rejects absolute, `.`/`..`, empty segments, backslash, control characters, FAT-illegal characters, trailing dot/space, and case-insensitive duplicates. Because FAT is case-insensitive it also rejects a file that collides with another path's directory (`Config` vs `config/a.txt`) and one directory spelled with different case (`Dir/a` vs `dir/b`). Names are data, never shell text: a literal launcher name such as `$(...).up` is valid and is written verbatim. |
| OS metadata | Packages may not contain `._*`, `.DS_Store` or Spotlight/fseventsd/Trashes entries. AppleDouble `._<launcher>` files can stop the CMU detecting an update ([TouchTune helper](https://github.com/Miatafy/TouchTune/blob/6061a6c98eeb1c348773ec4b2fd29eef3b39441e/macos-usb-eject.sh)), so sidecars the OS adds during writing are removed through the adapter and the drive is re-listed; if they cannot be removed the run fails. |
| Interrupted write / cancellation | Cancellation is checked again after every awaited identity recheck, so an abort that arrives while waiting still prevents the erase or the next write. Reported as `failed` / `cancelled` with `driveState: untouched` before erase or `erased-incomplete` after. |
| Corrupt write | Read-back SHA-256 of every file must match the plan; unexpected extra files fail. |

Results carry an honest `driveState`: `untouched`, `erased-incomplete` or `written-verified`. Verified means the bytes match the plan, not that the package works in a car.

## Tests

`test/drive-safety.test.cjs` uses an in-memory disk fixture (`test/fixtures/disk-image-adapter.cjs`) with fault injection. No real drive is touched.

## Still missing

A real macOS/Windows/Linux adapter (drive enumeration, unmount, format, eject), reviewed against the actual platform tools and exercised only on a disposable drive you authorize by exact device; filesystem choice and formatting; the package builder; and qualified feature packs.

## Neo compiler adapter

`desktop-core/neo-adapter.cjs` connects the external [Neo-MZD-AIO](https://github.com/yangwenbo99/Neo-MZD-AIO/tree/9db2bc287e13e67d38b670fa6f62981f62c59184/cli) compiler (GPL-3.0, reviewed commit `9db2bc2`) to drive preparation. Neo stays a separate program; none of its code is vendored here.

- `buildWithNeo` runs `build CONFIG --output DIR` only when the checkout's HEAD equals the reviewed commit, the output directory does not exist, paths are absolute, and a timeout and minimal environment apply. It fetches nothing; dependencies must already be installed. It is not an OS sandbox.
- `loadPackageFromDirectory` treats the output as untrusted data: symlinks, special files, unsafe names, OS metadata, empty packages and size-limit breaches reject the whole package instead of being skipped. The result feeds `createErasePlan`/`prepareDrive` unchanged.
- Generated installers are never executed.

Not covered: the adapter is tested against a stub compiler, not the real one. Neo's locked image library (Sharp 0.34.5) has high-severity advisories ([draft PR #8](https://github.com/Ameer-Jamal/mazda-connect-gen1-root/pull/8)), so adoption needs a corrected dependency set. Assembling a package says nothing about firmware compatibility; AIO's firmware-74 refusal is carried through unchanged and no bypass is added.

## macOS adapter

`desktop-core/macos-adapter.cjs` implements the adapter interface with `diskutil`, `plutil` and `ioreg` (USB serial, linked to the disk through its IOMedia node because `system_profiler` does not say which disk a serial belongs to).

- **Listing is read-only** and covers only `external physical` disks. A disk is the system disk if it is the parent or a physical store of `/`, or any volume on it mounts at `/` or `/System/Volumes/*`. Missing USB serial, unknown bus, or unknown flags make a drive ineligible (fail closed).
- **Erase is off unless authorized.** The adapter must be created with `authorizedErase: { deviceId, serial }` naming one exact drive. Immediately before `diskutil eraseDisk FAT32 MZD MBRFormat /dev/diskN` it re-describes the drive, requires the serial to match, and re-runs the eligibility check. Disk IDs must match `disk<N>`.
- **Writes** go to the single volume mounted under `/Volumes` for that disk, with a path-containment check, exclusive create and fsync. Reads, listing and sidecar removal use the same volume lookup.
- `eject(id)` exists but is not called by `prepareDrive`; the caller ejects after a verified result.

Validation: fixture command output (6 tests, including a full `prepareDrive` run against a temporary directory) and one real read-only listing on a Mac with no external drive attached, which caught a wrong `diskutil` argument order that the fixtures had hidden. **No erase or write has been run against a real drive.** FAT32/MBR is the common USB format but is not confirmed as required by every package; the 64 GiB size limit and 4 GiB FAT32 file limit are not enforced against real packages yet. Windows and Linux adapters do not exist.

### Real-stick listing result (2026-11-29, read-only)

One 62.9 GB USB stick (reported as "VendorCo ProductCode 3.0", USB product "Disk 3.0", vendor ID 0x048d, product ID 0x1234, NTFS) was listed. It classified as USB, removable, not internal, not system, writable, and eligible once the serial came from `ioreg`. The first version read `system_profiler` and found no serial, so the real stick was rejected; the fix links the serial to the disk through the `ioreg` tree. Nothing was written or erased. This generic controller's serial may not be unique across identical sticks; the identity fingerprint also includes size and model, which narrows but does not eliminate that risk. The system disk and the webcam on this Mac never appeared as candidates.

## Command-line companion

The desktop wizard is a static offline page and cannot reach drives, so the checks are wired into `tools/prepare-drive.cjs` (macOS, Node 22+):

```sh
node tools/prepare-drive.cjs list
node tools/prepare-drive.cjs prepare --device disk4 --serial SERIAL --package DIR [--confirm "PHRASE"] [--eject]
```

`prepare` only proceeds when the device id and serial both match an eligible drive, the package loads cleanly, and the exact phrase (drive serial plus size) is typed or passed with `--confirm`. It then erases, writes, verifies and reports `written-verified`. `desktop-core/prepare-flow.cjs` holds the logic and is tested with the fixture drive. The wizard's exported JSON review plan is not consumed by this command; the companion server below binds the live wizard plan instead.

## Local wizard companion (loopback server)

```sh
node tools/companion.cjs --package-root DIR [--port 4174]
```

Serves the wizard on `127.0.0.1` only (macOS adapter). On step 5 a panel labeled **generic USB file preparation, not car-ready** lists external USB candidates and the package folders directly under `--package-root`; nothing is pre-selected. Preview shows the wizard plan (generation, firmware, feature names, plan id), the exact erase target, and every file with size and SHA-256. **The selected tweaks do not build or validate the supplied package.** The erase button stays disabled until the exact confirmation phrase is typed, then the existing `prepare-flow` runs and the panel reports `VERIFIED`, `REJECTED` or `FAILED`, the drive state, and whether an optional eject succeeded, failed or was not attempted.

Guards: loopback peer and `Host` only; POST with `Origin` equal to the server origin, a per-run token embedded in the served page, `application/json`, required `Content-Length` of at most 4096 bytes, no chunked bodies; strict plan schema with catalog-checked feature ids; a preview is single-use, expires after 10 minutes, and is bound to the plan id, drive id and serial, and package manifest, so a changed plan, package or drive makes prepare refuse before any erase or write; package names are one plain directory name under the root, with link and special-file rejection; no shell is involved. Cancel discards the preview; there is no abort once erasing has started.

Limits: this prepares whatever files the user-supplied package contains and verifies them byte for byte. It generates no installer, MP3 metadata trick, AIO script or vehicle step, and success is not evidence that a car will accept the drive. Tests use only the in-memory fixture drive and in-process requests; no real disk was touched for this feature, and the browser panel itself was not exercised in a browser in the authoring environment (loopback binding was blocked).

### Real erase and write test (2026-11-29)

With the owner's explicit permission for that one empty drive (generic 62.9 GB stick, serial `7487481135053706894`, checked to hold only macOS index folders), the command erased it, formatted FAT32/MBR, wrote a harmless two-file test package (not a vehicle package), and verified it. An independent `shasum` comparison matched. A wrong confirmation phrase left the drive untouched.

**Finding:** macOS Spotlight began writing index files onto the new volume right after the erase. A first fix (writing `.metadata_never_index` and `.fseventsd/no_log`) did **not** work on a real re-test: the volume was already mounted and indexing, the run reported `erased-incomplete` for the stray files (the safety check did its job), and the drive had to be re-prepared. The adapter now runs `mdutil -i off` on the new volume right after formatting (no admin rights were needed on the test Mac) and then writes the two markers; those markers are treated as expected files and a package may not contain them. Re-run on the same stick: `written-verified`, only the package files plus the two markers present after 15 seconds, indexing reported disabled, independent checksums matching.

Still unverified: whether the CMU accepts a drive prepared this way (no car or CMU was involved), Windows/Linux, and files over 4 GiB on FAT32.
