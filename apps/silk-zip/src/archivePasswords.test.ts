import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArchiveListing } from "./archive.ts";

const listArchive = vi.hoisted(() => vi.fn());
vi.mock("./archive.ts", () => ({ listArchive }));
import { onPasswordRequest, openListing, passwordFor, rememberPassword } from "./archivePasswords.ts";

const listing = { path: "a.rar", format: "RAR5", engine: "", entries: [], warnings: [] } satisfies ArchiveListing;

/** Answers each password question in turn and records the error it came with. */
function answerWith(...answers: (string | null)[]): string[] {
  const errors: string[] = [];
  onPasswordRequest((request) => {
    if (!request) return;
    errors.push(request.error);
    request.answer(answers.shift() ?? null);
  });
  return errors;
}

describe("openListing", () => {
  beforeEach(() => {
    rememberPassword("a.rar", "");
    listArchive.mockReset().mockImplementation(async (_path: string, password: string) => {
      if (!password) throw "암호가 필요한 압축 파일입니다.";
      if (password !== "secret") throw "암호가 올바르지 않습니다.";
      return listing;
    });
  });

  it("asks again after a wrong password and remembers the right one", async () => {
    const errors = answerWith("wrong", "secret");
    expect(await openListing("a.rar")).toBe(listing);
    expect(errors).toEqual(["", "암호가 올바르지 않습니다."]);
    expect(passwordFor("a.rar")).toBe("secret");

    const again = answerWith();
    expect(await openListing("a.rar")).toBe(listing);
    expect(again).toEqual([]);
  });

  it("returns null when the user cancels", async () => {
    answerWith(null);
    expect(await openListing("a.rar")).toBeNull();
    expect(passwordFor("a.rar")).toBe("");
  });

  it("drops a remembered password that no longer fits without blaming the user", async () => {
    rememberPassword("a.rar", "old");
    const errors = answerWith("secret");
    expect(await openListing("a.rar")).toBe(listing);
    expect(errors).toEqual([""]);
  });

  it("passes on errors that are not about the password", async () => {
    const errors = answerWith("secret");
    listArchive.mockRejectedValue("압축 파일을 찾을 수 없습니다.");
    await expect(openListing("a.rar")).rejects.toBe("압축 파일을 찾을 수 없습니다.");
    expect(errors).toEqual([]);
  });
});
