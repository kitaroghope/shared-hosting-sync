# Changelog

## 0.1.11 — 28 December 2026

- Use OpenSSH POSIX rename when available to replace existing SFTP files
  atomically, including during parallel transfers.
- Show processed, uploaded and failed counts separately in the dashboard.

## 0.1.10 — 28 December 2026

- Prefer built-in SQLite and make the native driver optional. This fixes
  installation on Windows with Node.js 25 and no Visual Studio build tools.
- Keep the existing SQLite database and the Node.js 20 fallback driver.

## 0.1.9 — 28 December 2026

- Stream a ZIP over SSH for large batches of small files on compatible SFTP
  hosts. Disable it in advanced settings or with `DEVSYNC_SFTP_ZIP=false`.
- Fall back to individual SFTP transfers when the host cannot run the ZIP
  helper. Overlap small uploads and increase the write window for large files.
- Support Node.js 20.19 and newer with local storage through `better-sqlite3`.
- Update `basic-ftp` to 6.2.8 to address a directory listing parser issue.

## 0.1.8 — 18 November 2026

- Recover pending files after a delayed connection-limit response, even when a
  previously healthy worker has already closed.
- Reduce upload concurrency when the server reports a limit during transfers.
- Leave files pending and stop automatic retries if the server refuses transfers
  at the single-connection limit.

## 0.1.7 — 18 November 2026

- Group uploads by folder and order files by name, with parent folders before
  subfolders within each queue. Use one queue for strict folder-by-folder order.
- Open upload connections one at a time and fall back to fewer queues when the
  server explicitly reports a connection limit.
- Reuse an open Watch connection in retry rounds and retain the lower connection
  limit until Watch is stopped.

## 0.1.6 — 18 November 2026

- Reuse destination folder setup across each upload connection.
- Avoid an extra server request for every successful file by using unique temporary
  names and renaming only after transfer.
- Reduce repeated local path and SQLite statement preparation during large syncs.

## 0.1.5 — 18 November 2026

- List server folders before comparing local files during an initial scan, avoiding
  a separate server metadata request for every local file. Verified matches are
  saved to SQLite before the next sync.
- Upload through three independent connections by default, balanced by file size.
  Idle workers take pending work from other queues.
- Return interrupted files to the pending queue for healthy workers, with bounded
  retries and completion-based progress. Failed files remain pending in SQLite.
- Show individual queue status in the dashboard and allow 1–8 parallel uploads
  through project settings, DEVSYNC_CONCURRENCY, or --concurrency.

## 0.1.4 — 27 October 2026

- Use persistent per-file sync records for fast local size and timestamp checks.
  Unchanged syncs and previews no longer connect to the server.
- Add a confirmed, read-only Scan server / Initial sync action to seed matching
  files before the first sync, with baseline status and setup guidance.
- Share sync records across CLI, dashboard, and watch; record successful uploads
  individually, and keep failed uploads and in-flight edits pending for retry.

- Add a DevSync SVG logo to the dashboard header, About & Help, and browser tab.
- Show the running app version beside the logo in About & Help, loaded from package
  metadata on startup and refreshed whenever Help opens.

## 0.1.3 — 27 October 2026

- Add a styled console startup banner with app version and creator contact details,
  terminal-aware colors, and a compact layout for narrow terminals.
- Add a dedicated dashboard About & Help section with creator details, the running
  version, setup guidance, troubleshooting, and documentation links.
- Keep unfinished project setup intact while About & Help is open.

## 0.1.1 — 26 October 2026

- Fix dashboard “Edit setup” so saved projects can change their local folder,
  including after the original folder has moved.
- Retain the existing project, saved credentials, and server destination when
  changing folders, and load environment settings from the replacement folder.
- Reject replacement folders already assigned to another project.

## 0.1.0 — 21 October 2026

First release of shared-hosting-sync, developed under the devsync name.

- Global `shared-hosting-sync` command with `devsync` as an alias.
- Terminal and local dashboard onboarding, project-folder environment discovery,
  encrypted saved credentials, and local/server folder selection.
- FTP, verified FTPS, and SFTP previews, deploy, changed-file sync, and watching.
- Content comparison, enforced secret/dependency exclusions, temporary-file
  uploads, progress, activity, and file-level errors.
- Shared local CLI/UI operation locks, bounded connection recovery, and watch retries.

Requires Node.js 24 or newer. Remote deletions, builds, dependency installation,
deployment history, and rollback are not included. See README.md for behavior.
