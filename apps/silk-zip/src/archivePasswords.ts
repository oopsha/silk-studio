import { listArchive, type ArchiveListing } from "./archive.ts";

/** Passwords that opened an archive, kept in memory only so the same one is not asked for twice. */
const known = new Map<string, string>();

export function passwordFor(path: string): string {
  return known.get(path) ?? "";
}

export function rememberPassword(path: string, password: string): void {
  if (password) known.set(path, password);
  else known.delete(path);
}

/** `error` is empty the first time and says what was wrong with the previous password after that. */
export type PasswordRequest = { path: string; error: string; answer: (password: string | null) => void };

let show: ((request: PasswordRequest | null) => void) | null = null;

/** Connects the password dialog; returns how to disconnect it. */
export function onPasswordRequest(listener: (request: PasswordRequest | null) => void): () => void {
  show = listener;
  return () => { if (show === listener) show = null; };
}

function ask(path: string, error: string): Promise<string | null> {
  return new Promise((resolve) => {
    if (!show) { resolve(null); return; }
    show({ path, error, answer: (password) => { show?.(null); resolve(password); } });
  });
}

/** Lists an archive, asking for the password when its file names are encrypted. `null` when the user cancels. */
export async function openListing(path: string): Promise<ArchiveListing | null> {
  let password = passwordFor(path);
  // A remembered password that no longer fits (the file was replaced) is not the user's mistake.
  let typed = false;
  for (;;) {
    try {
      const listing = await listArchive(path, password);
      rememberPassword(path, password);
      return listing;
    } catch (reason) {
      const message = String(reason);
      if (!message.includes("암호")) throw reason;
      rememberPassword(path, "");
      const answer = await ask(path, typed ? message : "");
      if (answer === null) return null;
      password = answer;
      typed = true;
    }
  }
}
