import { execFile } from "node:child_process";

export interface DetailedGitStatus {
  branch: string | null;
  detached: boolean;
  oid?: string;
  ahead: number;
  behind: number;
  staged: number;
  modified: number;
  untracked: number;
  conflicted: number;
}

/**
 * Parses `git status --porcelain=v2 --branch` output into exact counts for
 * staged, modified, untracked, conflicted, and ahead/behind commits.
 */
export function parseGitPorcelainV2(stdout: string): DetailedGitStatus {
  const status: DetailedGitStatus = {
    branch: null,
    detached: false,
    ahead: 0,
    behind: 0,
    staged: 0,
    modified: 0,
    untracked: 0,
    conflicted: 0,
  };

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line) continue;

    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();
      if (oid && oid !== "(initial)") {
        status.oid = oid.slice(0, 7);
      }
      continue;
    }

    if (line.startsWith("# branch.head ")) {
      const head = line.slice("# branch.head ".length).trim();
      if (head === "(detached)") {
        status.detached = true;
        status.branch = null;
      } else {
        status.branch = head;
      }
      continue;
    }

    if (line.startsWith("# branch.ab ")) {
      const match = /\+(\d+)\s+-(\d+)/.exec(line);
      if (match) {
        status.ahead = Number(match[1]);
        status.behind = Number(match[2]);
      }
      continue;
    }

    if (line.startsWith("? ")) {
      status.untracked += 1;
      continue;
    }

    if (line.startsWith("u ")) {
      status.conflicted += 1;
      continue;
    }

    if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const xy = line.slice(2, 4);
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") status.staged += 1;
      if (y !== ".") status.modified += 1;
    }
  }

  return status;
}

/**
 * Fetches detailed Git status asynchronously without blocking the TUI thread.
 * Returns `null` when `cwd` is not inside a Git repository or `git` fails.
 */
export async function readDetailedGitStatus(
  cwd: string,
  timeoutMs: number = 2500,
): Promise<DetailedGitStatus | null> {
  return await new Promise<DetailedGitStatus | null>((resolve) => {
    execFile(
      "git",
      ["status", "--porcelain=v2", "--branch"],
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 512 * 1024,
      },
      (error, stdout) => {
        if (error || typeof stdout !== "string") {
          resolve(null);
          return;
        }
        resolve(parseGitPorcelainV2(stdout));
      },
    );
  });
}
