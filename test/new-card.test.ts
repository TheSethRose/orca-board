import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHIEF_DONE_MEANS,
  CreateFailedError,
  CreateUncertainError,
  createChiefItem,
  createItemForBot,
  createItemForBotWithUid,
  isLoopbackAddress,
  listKnownBots,
  type NewCardInput,
  parseChiefHomeChatId,
  parseCreatedNumber,
  parseCreatedUid,
  parseNewCardInput,
  readWakeUrl,
  resolveBotName,
  wakeBot,
  wakeChief,
} from "../src/new-card";
import { CliError, type Runner } from "../src/orca";

const created = (number: number) =>
  JSON.stringify({ ok: true, result: { item: { uid: "itm_fake", number } } });

const chiefChats = (id: string) =>
  JSON.stringify({
    ok: true,
    result: { chats: [{ id, home: true, homeOf: "owner", closed: false, title: "Home" }] },
  });

function fakeRunner(reply: { stdout: string; code?: number; stderr?: string }): {
  run: Runner;
  calls: string[][];
  envs: (Record<string, string> | undefined)[];
} {
  const calls: string[][] = [];
  const envs: (Record<string, string> | undefined)[] = [];
  const run: Runner = async (args, _signal, env) => {
    calls.push(args);
    envs.push(env);
    if (args[0] === "bot" && args[1] === "chats") {
      return { stdout: chiefChats("chief-home-session"), stderr: "", code: 0 };
    }
    return { stdout: reply.stdout, stderr: reply.stderr ?? "", code: reply.code ?? 0 };
  };
  return { run, calls, envs };
}

const defaultInput = (over: Partial<NewCardInput> = {}): NewCardInput => ({
  title: "Hello",
  details: "",
  bot: "Chief",
  botExplicit: false,
  doneMeans: CHIEF_DONE_MEANS,
  idempotencyKey: null,
  ...over,
});

describe("parseNewCardInput", () => {
  test("trims the title and keeps the details as typed, with Chief and the default done-means", () => {
    expect(parseNewCardInput({ title: "  Fix the thing  ", details: "**why**\n- one" })).toEqual(
      defaultInput({ title: "Fix the thing", details: "**why**\n- one" }),
    );
  });

  test("details default to empty", () => {
    expect(parseNewCardInput({ title: "Hello" })).toEqual(defaultInput());
  });

  test("a named bot is trimmed and flagged as chosen", () => {
    expect(parseNewCardInput({ title: "Hello", bot: "  Atlas  " })).toEqual(
      defaultInput({ bot: "Atlas", botExplicit: true }),
    );
  });

  test.each(["", "   ", null])("an empty bot (%p) means Chief, not chosen", (bot) => {
    expect(parseNewCardInput({ title: "Hello", bot })).toEqual(defaultInput());
  });

  test("done-means is trimmed at both ends and kept as entered inside", () => {
    expect(
      parseNewCardInput({ title: "Hello", doneMeans: "  Ships it when tests pass  " }),
    ).toEqual(defaultInput({ doneMeans: "Ships it when tests pass" }));
  });

  test.each(["   ", null])("a blank done-means (%p) means the default text", (doneMeans) => {
    expect(parseNewCardInput({ title: "Hello", doneMeans })).toEqual(defaultInput());
  });

  test("an explicitly empty done-means stores empty, unlike an absent one", () => {
    expect(parseNewCardInput({ title: "Hello", doneMeans: "" })).toEqual(
      defaultInput({ doneMeans: "" }),
    );
    expect(parseNewCardInput({ title: "Hello" })).toEqual(defaultInput());
  });

  test("the save key is trimmed, and an empty one means no key", () => {
    expect(parseNewCardInput({ title: "Hello", idempotencyKey: "  save-1  " })).toEqual(
      defaultInput({ idempotencyKey: "save-1" }),
    );
    expect(parseNewCardInput({ title: "Hello", idempotencyKey: "   " })).toEqual(defaultInput());
  });

  test("rejects non-text bot, done-means, and save key", () => {
    expect(() => parseNewCardInput({ title: "Hello", bot: 42 })).toThrow(/bot/);
    expect(() => parseNewCardInput({ title: "Hello", doneMeans: 42 })).toThrow(/Done means/);
    expect(() => parseNewCardInput({ title: "Hello", idempotencyKey: 42 })).toThrow(/save key/);
    expect(() => parseNewCardInput({ title: "Hello", idempotencyKey: "k".repeat(129) })).toThrow(
      /save key/,
    );
  });

  test.each([{}, { title: "" }, { title: "   " }, { title: 42 }, { details: "x" }, null, "nope"])(
    "rejects %p",
    (value) => {
      expect(() => parseNewCardInput(value)).toThrow(/title|JSON/i);
    },
  );

  test("rejects non-text details", () => {
    expect(() => parseNewCardInput({ title: "Hello", details: 12 })).toThrow(/Details/);
  });
});

describe("parseCreatedNumber", () => {
  test("reads the number from result.item", () => {
    expect(parseCreatedNumber(created(42))).toBe(42);
  });

  test("reads the number from result directly", () => {
    expect(parseCreatedNumber(JSON.stringify({ ok: true, result: { number: 7 } }))).toBe(7);
  });

  test("an ok:false envelope is a definite failure", () => {
    const stdout = JSON.stringify({ ok: false, error: { message: "nope" } });
    expect(() => parseCreatedNumber(stdout)).toThrow(CreateFailedError);
  });

  test.each([1.5, -3, 0, 9_007_199_254_740_992])("rejects the number %s as uncertain", (number) => {
    expect(() => parseCreatedNumber(created(number))).toThrow(CreateUncertainError);
  });

  test("a numeric id alone is not an item number", () => {
    const stdout = JSON.stringify({ ok: true, result: { item: { id: 42 } } });
    expect(() => parseCreatedNumber(stdout)).toThrow(CreateUncertainError);
  });

  test.each(["not json", "{}", JSON.stringify({ ok: true, result: {} }), "[]"])(
    "unreadable replies are uncertain: %s",
    (stdout) => {
      expect(() => parseCreatedNumber(stdout)).toThrow(CreateUncertainError);
    },
  );
});

describe("parseCreatedUid", () => {
  test("reads the uid from result.item, then a string id, then the result level", () => {
    expect(parseCreatedUid(created(42))).toBe("itm_fake");
    expect(
      parseCreatedUid(JSON.stringify({ ok: true, result: { item: { id: "itm_by_id" } } })),
    ).toBe("itm_by_id");
    expect(
      parseCreatedUid(JSON.stringify({ ok: true, result: { uid: "itm_top", number: 3 } })),
    ).toBe("itm_top");
  });

  test("a numeric id, a missing uid, or an unreadable reply yields null", () => {
    expect(
      parseCreatedUid(JSON.stringify({ ok: true, result: { item: { id: 42, number: 42 } } })),
    ).toBeNull();
    expect(parseCreatedUid(JSON.stringify({ ok: true, result: { number: 7 } }))).toBeNull();
    expect(parseCreatedUid("not json")).toBeNull();
    expect(parseCreatedUid(JSON.stringify({ ok: false, error: { message: "nope" } }))).toBeNull();
    expect(
      parseCreatedUid(JSON.stringify({ ok: true, result: { item: { uid: "../escape" } } })),
    ).toBeNull();
  });

  test("createItemForBotWithUid returns the number and the uid together", async () => {
    const { run } = fakeRunner({ stdout: created(56) });
    await expect(createItemForBotWithUid(run, defaultInput())).resolves.toEqual({
      number: 56,
      uid: "itm_fake",
    });

    const numberOnly = fakeRunner({
      stdout: JSON.stringify({ ok: true, result: { number: 9 } }),
    });
    await expect(createItemForBotWithUid(numberOnly.run, defaultInput())).resolves.toEqual({
      number: 9,
      uid: null,
    });
  });
});

describe("parseChiefHomeChatId", () => {
  test("reads the home chat id", () => {
    const stdout = JSON.stringify({
      ok: true,
      result: {
        chats: [
          { id: "chat-1", home: false },
          { id: "chat-home", home: true },
        ],
      },
    });
    expect(parseChiefHomeChatId(stdout)).toBe("chat-home");
  });

  test("picks the owner home when a teammate home is listed first by activity", () => {
    const stdout = JSON.stringify({
      ok: true,
      result: {
        chats: [
          { id: "teammate-home", home: true, homeOf: "account-9", closed: false },
          { id: "busy-chat", home: false, closed: false },
          { id: "owner-home", home: true, homeOf: "owner", closed: false },
        ],
      },
    });
    expect(parseChiefHomeChatId(stdout)).toBe("owner-home");
  });

  test("skips closed and archived owner-home entries", () => {
    const stdout = JSON.stringify({
      ok: true,
      result: {
        chats: [
          { id: "closed-home", home: true, homeOf: "owner", closed: true },
          { id: "archived-home", home: true, homeOf: "owner", archived: true },
          { id: "open-home", home: true, homeOf: "owner", closed: false },
        ],
      },
    });
    expect(parseChiefHomeChatId(stdout)).toBe("open-home");
  });

  test("fails when every owner-home entry is closed, with no home-flag fallback", () => {
    const stdout = JSON.stringify({
      ok: true,
      result: {
        chats: [
          { id: "closed-home", home: true, homeOf: "owner", closed: true },
          { id: "teammate-home", home: true, homeOf: "account-9", closed: false },
        ],
      },
    });
    expect(() => parseChiefHomeChatId(stdout)).toThrow(CreateFailedError);
  });

  test("uses homeOf when any entry carries it, even if an earlier home chat has none", () => {
    const stdout = JSON.stringify({
      ok: true,
      result: {
        chats: [
          { id: "first-home", home: true },
          { id: "owner-home", home: true, homeOf: "owner", closed: false },
        ],
      },
    });
    expect(parseChiefHomeChatId(stdout)).toBe("owner-home");
  });

  test("falls back to the old home-flag logic when no entry carries homeOf", () => {
    const stdout = JSON.stringify({
      ok: true,
      result: {
        chats: [
          { id: "busy-chat", home: false },
          { id: "first-home", home: true },
          { id: "later-home", home: true },
        ],
      },
    });
    expect(parseChiefHomeChatId(stdout)).toBe("first-home");
  });

  test("the legacy fallback skips closed and archived home chats", () => {
    const stdout = JSON.stringify({
      ok: true,
      result: {
        chats: [
          { id: "closed-home", home: true, closed: true },
          { id: "archived-home", home: true, archived: true },
          { id: "busy-chat", home: false },
          { id: "open-home", home: true, closed: false },
        ],
      },
    });
    expect(parseChiefHomeChatId(stdout)).toBe("open-home");
  });

  test("the legacy fallback fails when every home chat is closed or archived", () => {
    const stdout = JSON.stringify({
      ok: true,
      result: {
        chats: [
          { id: "closed-home", home: true, closed: true },
          { id: "archived-home", home: true, archived: true },
        ],
      },
    });
    expect(() => parseChiefHomeChatId(stdout)).toThrow(CreateFailedError);
  });

  test("an ok:false envelope is a definite failure carrying its message", async () => {
    const stdout = JSON.stringify({ ok: false, error: { message: "no chats here" } });
    try {
      parseChiefHomeChatId(stdout);
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(CreateFailedError);
      expect((error as CreateFailedError).detail).toBe("no chats here");
    }
  });

  test.each([
    "not json",
    "{}",
    JSON.stringify({ ok: true, result: { chats: [] } }),
    JSON.stringify({ ok: true, result: { chats: [{ id: "x", home: false }] } }),
  ])("a reply without a home chat is a definite failure: %s", (stdout) => {
    expect(() => parseChiefHomeChatId(stdout)).toThrow(CreateFailedError);
  });
});

describe("createChiefItem", () => {
  test("passes title, description, done-means,-for Chief and --json", async () => {
    const { run, calls, envs } = fakeRunner({ stdout: created(55) });
    const number = await createChiefItem(run, {
      title: "Made up title",
      details: "**Bold** details",
    });
    expect(number).toBe(55);
    expect(calls).toEqual([
      ["bot", "chats", "--bot", "Chief", "--json"],
      [
        "bot",
        "item",
        "add",
        "--title",
        "Made up title",
        "--description",
        "**Bold** details",
        "--done-means",
        CHIEF_DONE_MEANS,
        "--for",
        "bot:Chief",
        "--json",
      ],
    ]);
    // The write runs as Chief's home chat session; the read needs no caller identity.
    expect(envs[0]).toBeUndefined();
    expect(envs[1]).toEqual({ ORCA_AGENT_SESSION_ID: "chief-home-session" });
  });

  test("omits --description when the details are blank", async () => {
    const { run, calls } = fakeRunner({ stdout: created(56) });
    await expect(createChiefItem(run, { title: "T", details: "  \n " })).resolves.toBe(56);
    expect(calls[1]).not.toContain("--description");
    expect(calls[1]).toContain("--for");
    expect(calls[1]).toContain("bot:Chief");
  });

  test("a failed CLI exit carries trimmed, capped stderr as detail", async () => {
    const { run } = fakeRunner({ stdout: "", code: 1, stderr: "  stub CLI boom  \n" });
    const error = await createChiefItem(run, { title: "T", details: "" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CreateFailedError);
    expect((error as CreateFailedError).detail).toBe("stub CLI boom");
    expect((error as CreateFailedError).stage).toBe("item add");
    expect((error as CreateFailedError).exitCode).toBe(1);
    expect((error as Error).message).not.toContain("stub CLI boom");
  });

  test("stderr with the session id, a URL, title and details is sanitized to one line", async () => {
    const { run } = fakeRunner({
      stdout: "",
      code: 1,
      stderr:
        "line one chief-home-session\nsee http://example.test/secret at My Title with my details end",
    });
    const error = await createChiefItem(run, { title: "My Title", details: "my details" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CreateFailedError);
    const detail = (error as CreateFailedError).detail ?? "";
    expect(detail).toBe("line one [redacted] see [url] at [redacted] with [redacted] end");
    expect(detail).not.toContain("\n");
    expect(detail).not.toContain("chief-home-session");
    expect(detail).not.toContain("example.test");
    expect(detail).not.toContain("My Title");
    expect(detail).not.toContain("my details");
    expect((error as CreateFailedError).stage).toBe("item add");
    expect((error as CreateFailedError).exitCode).toBe(1);
  });

  test("an uppercase-scheme URL in stderr is redacted", async () => {
    const { run } = fakeRunner({
      stdout: "",
      code: 1,
      stderr: "see HTTP://EXAMPLE.TEST/secret now",
    });
    const error = await createChiefItem(run, { title: "CardOne", details: "" }).catch(
      (caught: unknown) => caught,
    );
    expect((error as CreateFailedError).detail).toBe("see [url] now");
  });

  test("a title contained in a URL leaves no part of that URL behind", async () => {
    const { run } = fakeRunner({
      stdout: "",
      code: 1,
      stderr: "go http://x.test/secret/path end",
    });
    const error = await createChiefItem(run, { title: "secret", details: "" }).catch(
      (caught: unknown) => caught,
    );
    const detail = (error as CreateFailedError).detail ?? "";
    expect(detail).toBe("go [redacted] end");
    expect(detail).not.toContain("http");
    expect(detail).not.toContain("x.test");
    expect(detail).not.toContain("secret");
    expect(detail).not.toContain("/path");
  });

  test("a sensitive value spanning a URL token is fully redacted", async () => {
    const { run } = fakeRunner({
      stdout: "",
      code: 1,
      stderr: "fail alpha http://x.test/y omega done",
    });
    const error = await createChiefItem(run, {
      title: "T",
      details: "alpha http://x.test/y omega",
    }).catch((caught: unknown) => caught);
    const detail = (error as CreateFailedError).detail ?? "";
    expect(detail).toBe("fail [redacted] done");
    expect(detail).not.toContain("alpha");
    expect(detail).not.toContain("omega");
    expect(detail).not.toContain("x.test");
  });

  test("a spawn failure carries only the safe error code and the spawn stage", async () => {
    const run: Runner = async () => {
      throw new CliError("Could not start the Orca CLI (`/secret/path/orca`).", "ENOENT");
    };
    const error = await createChiefItem(run, { title: "T", details: "" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CreateFailedError);
    expect((error as CreateFailedError).stage).toBe("spawn");
    expect((error as CreateFailedError).detail).toBe("ENOENT");
    expect((error as CreateFailedError).exitCode).toBeUndefined();
    expect((error as Error).message).not.toContain("/secret/path");
  });

  test("a timed-out CLI call keeps its stage with the timeout code as detail", async () => {
    const run: Runner = async (args) => {
      if (args[1] === "chats") {
        return { stdout: chiefChats("chief-home-session"), stderr: "", code: 0 };
      }
      throw new CliError("The Orca CLI did not answer within 20s.", "timeout");
    };
    const error = await createChiefItem(run, { title: "T", details: "" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CreateFailedError);
    expect((error as CreateFailedError).stage).toBe("item add");
    expect((error as CreateFailedError).detail).toBe("timeout");
  });

  test("a timed-out item add that printed a success reply is uncertain, not a definite failure", async () => {
    const run: Runner = async (args) => {
      if (args[1] === "chats") {
        return { stdout: chiefChats("chief-home-session"), stderr: "", code: 0 };
      }
      throw new CliError("The Orca CLI did not answer within 20s.", "timeout", created(55));
    };
    await expect(createChiefItem(run, { title: "T", details: "" })).rejects.toThrow(
      CreateUncertainError,
    );
  });

  test("a timed-out item add that printed a success envelope without a number is uncertain", async () => {
    const run: Runner = async (args) => {
      if (args[1] === "chats") {
        return { stdout: chiefChats("chief-home-session"), stderr: "", code: 0 };
      }
      throw new CliError(
        "The Orca CLI did not answer within 20s.",
        "timeout",
        JSON.stringify({ ok: true, result: {} }),
      );
    };
    await expect(createChiefItem(run, { title: "T", details: "" })).rejects.toThrow(
      CreateUncertainError,
    );
  });

  test("a timed-out item add that printed a refusal stays a definite failure", async () => {
    const run: Runner = async (args) => {
      if (args[1] === "chats") {
        return { stdout: chiefChats("chief-home-session"), stderr: "", code: 0 };
      }
      throw new CliError(
        "The Orca CLI did not answer within 20s.",
        "timeout",
        JSON.stringify({ ok: false, error: { message: "nope" } }),
      );
    };
    const error = await createChiefItem(run, { title: "T", details: "" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CreateFailedError);
    expect((error as CreateFailedError).stage).toBe("item add");
    expect((error as CreateFailedError).detail).toBe("timeout");
  });

  test("stderr detail is capped in length", async () => {
    const { run } = fakeRunner({ stdout: "", code: 1, stderr: "x".repeat(600) });
    const error = await createChiefItem(run, { title: "T", details: "" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CreateFailedError);
    expect((error as CreateFailedError).detail).toHaveLength(500);
  });

  test("an ok:false reply carries the envelope message when stderr is empty", async () => {
    const { run } = fakeRunner({
      stdout: JSON.stringify({ ok: false, error: { message: "  no such bot  " } }),
    });
    const error = await createChiefItem(run, { title: "T", details: "" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CreateFailedError);
    expect((error as CreateFailedError).detail).toBe("no such bot");
  });

  test("when the chats lookup fails, no item add is attempted", async () => {
    const calls: string[][] = [];
    const run: Runner = async (args) => {
      calls.push(args);
      return { stdout: "", stderr: "  chats boom http://x.test/y\nnext line  ", code: 2 };
    };
    const error = await createChiefItem(run, { title: "T", details: "" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CreateFailedError);
    expect((error as CreateFailedError).detail).toBe("chats boom [url] next line");
    expect((error as CreateFailedError).stage).toBe("chat lookup");
    expect((error as CreateFailedError).exitCode).toBe(2);
    expect(calls).toEqual([["bot", "chats", "--bot", "Chief", "--json"]]);
  });

  test("throws without echoing the input when the CLI fails", async () => {
    const { run } = fakeRunner({ stdout: "", code: 1 });
    await expect(
      createChiefItem(run, { title: "Secret made up title", details: "secret details" }),
    ).rejects.toThrow(CreateFailedError);
  });

  test("a non-zero exit stays a definite failure even with a numbered reply", async () => {
    const { run } = fakeRunner({ stdout: created(55), code: 1 });
    await expect(createChiefItem(run, { title: "T", details: "" })).rejects.toThrow(
      CreateFailedError,
    );
  });

  test("an ok:false reply at exit 0 is a definite failure", async () => {
    const { run } = fakeRunner({
      stdout: JSON.stringify({ ok: false, error: { message: "nope" } }),
    });
    await expect(createChiefItem(run, { title: "T", details: "" })).rejects.toThrow(
      CreateFailedError,
    );
  });

  test("exit 0 without a usable number is uncertain, not a plain failure", async () => {
    const { run } = fakeRunner({ stdout: JSON.stringify({ ok: true, result: {} }) });
    await expect(createChiefItem(run, { title: "T", details: "" })).rejects.toThrow(
      CreateUncertainError,
    );
  });

  test("non-JSON output at exit 0 is uncertain", async () => {
    const { run } = fakeRunner({ stdout: "saved, probably" });
    await expect(createChiefItem(run, { title: "T", details: "" })).rejects.toThrow(
      CreateUncertainError,
    );
  });
});

describe("resolveBotName", () => {
  test("an exact match is the stored name", () => {
    expect(resolveBotName(["Chief", "Atlas"], "Atlas")).toBe("Atlas");
  });

  test("a case-only difference resolves to the stored spelling", () => {
    expect(resolveBotName(["Chief", "Atlas"], "atlas")).toBe("Atlas");
  });

  test("an unknown name resolves to null", () => {
    expect(resolveBotName(["Chief", "Atlas"], "Nope")).toBeNull();
  });
});

describe("listKnownBots", () => {
  test("reads the bot names from the bot list reply", async () => {
    const run: Runner = async () => ({
      stdout: JSON.stringify({
        ok: true,
        result: { bots: [{ name: "Chief" }, { name: "Atlas" }] },
      }),
      stderr: "",
      code: 0,
    });
    await expect(listKnownBots(run, defaultInput())).resolves.toEqual(["Chief", "Atlas"]);
  });

  test("a failed bot list is a definite failure at the bot list step", async () => {
    const run: Runner = async () => ({ stdout: "", stderr: "boom", code: 2 });
    const error = await listKnownBots(run, defaultInput()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CreateFailedError);
    expect((error as CreateFailedError).stage).toBe("bot list");
    expect((error as CreateFailedError).exitCode).toBe(2);
  });
});

describe("createItemForBot", () => {
  test("looks up the chosen bot's home chat and creates its item with the entered done-means", async () => {
    const { run, calls, envs } = fakeRunner({ stdout: created(61) });
    const number = await createItemForBot(
      run,
      defaultInput({
        title: "Atlas card",
        details: "some details",
        bot: "Atlas",
        botExplicit: true,
        doneMeans: "Atlas ships it",
      }),
    );
    expect(number).toBe(61);
    expect(calls).toEqual([
      ["bot", "chats", "--bot", "Atlas", "--json"],
      [
        "bot",
        "item",
        "add",
        "--title",
        "Atlas card",
        "--description",
        "some details",
        "--done-means",
        "Atlas ships it",
        "--for",
        "bot:Atlas",
        "--json",
      ],
    ]);
    // The write runs as the recipient bot's home chat session, never as Chief's.
    expect(envs[0]).toBeUndefined();
    expect(envs[1]).toEqual({ ORCA_AGENT_SESSION_ID: "chief-home-session" });
  });

  test("a default Chief input creates Chief's item with the default done-means", async () => {
    const { run, calls } = fakeRunner({ stdout: created(62) });
    await createItemForBot(run, defaultInput({ title: "Chief card" }));
    expect(calls[0]).toEqual(["bot", "chats", "--bot", "Chief", "--json"]);
    expect(calls[1]).toContain("bot:Chief");
    expect(calls[1]).toContain(CHIEF_DONE_MEANS);
  });

  test("an explicitly empty done-means reaches the CLI as an empty argument", async () => {
    const { run, calls } = fakeRunner({ stdout: created(63) });
    const input = parseNewCardInput({ title: "Form card", details: "", doneMeans: "" });
    await createItemForBot(run, input);
    const add = calls[1] as string[];
    expect(add[add.indexOf("--done-means") + 1]).toBe("");
    expect(add).toContain("bot:Chief");
  });
});

describe("readWakeUrl", () => {
  let dir = "";

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  test("a missing file means no wake URL", async () => {
    dir = await mkdtemp(join(tmpdir(), "orca-board-wake-"));
    expect(await readWakeUrl(join(dir, "does-not-exist"))).toBeNull();
  });

  test("a blank file means no wake URL", async () => {
    dir = await mkdtemp(join(tmpdir(), "orca-board-wake-"));
    const path = join(dir, "wake-url");
    await writeFile(path, "  \n\t\n");
    expect(await readWakeUrl(path)).toBeNull();
  });

  test("surrounding whitespace is trimmed", async () => {
    dir = await mkdtemp(join(tmpdir(), "orca-board-wake-"));
    const path = join(dir, "wake-url");
    await writeFile(path, "  http://127.0.0.1:9/fake-wake \n");
    expect(await readWakeUrl(path)).toBe("http://127.0.0.1:9/fake-wake");
  });
});

describe("wakeChief", () => {
  test("POSTs the bot, number and title JSON to a localhost stub", async () => {
    const seen: { method: string; type: string | null; body: unknown }[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push({
          method: req.method,
          type: req.headers.get("content-type"),
          body: await req.json().catch(() => null),
        });
        return new Response(null, { status: 204 });
      },
    });
    try {
      const ok = await wakeChief({
        url: `http://127.0.0.1:${stub.port}/fake-wake`,
        number: 77,
        title: "Wake me",
      });
      expect(ok).toBe(true);
      expect(seen).toEqual([
        {
          method: "POST",
          type: "application/json",
          body: { bot: "Chief", number: 77, title: "Wake me" },
        },
      ]);
    } finally {
      stub.stop(true);
    }
  });

  test("wakeBot POSTs the chosen bot, so no wake goes to Chief", async () => {
    const seen: unknown[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null));
        return new Response(null, { status: 200 });
      },
    });
    try {
      const ok = await wakeBot({
        url: `http://127.0.0.1:${stub.port}/fake-wake`,
        bot: "Atlas",
        number: 88,
        title: "For Atlas",
      });
      expect(ok).toBe(true);
      expect(seen).toEqual([{ bot: "Atlas", number: 88, title: "For Atlas" }]);
    } finally {
      stub.stop(true);
    }
  });

  test("a failing wake is a quiet false", async () => {
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("no", { status: 500 }),
    });
    const port = stub.port;
    stub.stop(true);
    // Nothing listens on that port now, so the POST cannot connect.
    expect(
      await wakeChief({ url: `http://127.0.0.1:${port}/fake-wake`, number: 1, title: "T" }),
    ).toBe(false);
  });

  test("a slow wake times out as false, fast", async () => {
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        await Bun.sleep(2_000);
        return new Response(null, { status: 200 });
      },
    });
    try {
      const started = Date.now();
      const ok = await wakeChief({
        url: `http://127.0.0.1:${stub.port}/fake-wake`,
        number: 1,
        title: "T",
        timeoutMs: 50,
      });
      expect(ok).toBe(false);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      stub.stop(true);
    }
  });
});

describe("isLoopbackAddress", () => {
  test.each(["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1"])("%s is loopback", (ip) => {
    expect(isLoopbackAddress(ip)).toBe(true);
  });

  test.each(["8.8.8.8", "192.168.1.5", "10.0.0.1", "evil.example", "", null, undefined])(
    "%p is not loopback",
    (ip) => {
      expect(isLoopbackAddress(ip)).toBe(false);
    },
  );
});

/** A spawned board server on a random port, with the env given by the test. */
interface Board {
  port: number;
  stop: () => void;
  /** Everything the server has written to stderr so far. */
  stderrText: () => string;
}

const stoppers: (() => void)[] = [];

afterEach(() => {
  for (const stop of stoppers.splice(0)) stop();
});

async function startBoard(env: Record<string, string>): Promise<Board> {
  const port = 46_000 + Math.floor(Math.random() * 1_000);
  const proc = Bun.spawn(["bun", "src/server.ts"], {
    env: { ...process.env, PORT: String(port), ORCA_BOARD_FIXTURE: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  let errText = "";
  const errReader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await errReader.read();
        if (done) return;
        errText += new TextDecoder().decode(value);
      }
    } catch {
      // The server went away; whatever was captured stays captured.
    }
  })();
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  while (!out.includes("orca-board on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const board: Board = { port, stop: () => proc.kill(), stderrText: () => errText };
  stoppers.push(board.stop);
  return board;
}

function httpRequest(
  port: number,
  method: string,
  path: string,
  body: string | undefined,
  host: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = { host, ...extraHeaders };
  if (body && !("content-type" in headers)) headers["content-type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers,
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const postCard = (
  board: Board,
  payload: unknown,
  opts: { host?: string; origin?: string; contentType?: string } = {},
) =>
  httpRequest(
    board.port,
    "POST",
    "/api/items",
    JSON.stringify(payload),
    opts.host ?? `127.0.0.1:${board.port}`,
    {
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(opts.contentType ? { "content-type": opts.contentType } : {}),
    },
  );

/** A fake `orca` executable: records its arguments, then plays back canned JSON. */
async function writeFakeOrca(
  dir: string,
  opts: {
    addReply?: string;
    addExit?: number;
    addStderr?: string;
    chatsExit?: number;
    chatsStderr?: string;
    bots?: string[];
  } = {},
): Promise<{ cli: string; argsFile: string }> {
  const argsFile = join(dir, "orca-args.txt");
  await writeFile(argsFile, "");
  const cli = join(dir, "fake-orca");
  const botsReply = JSON.stringify({
    ok: true,
    result: { bots: (opts.bots ?? ["Chief", "Atlas"]).map((name) => ({ name })) },
  });
  await writeFile(
    cli,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> '${argsFile}'`,
      `printf '%s\\n' '---' >> '${argsFile}'`,
      'case " $* " in',
      '  *" item add "*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "chief-home-session" ] || [ "$ORCA_AGENT_SESSION_ID" = "atlas-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      `    printf '%s\\n' '${opts.addReply ?? created(777)}'`,
      ...(opts.addStderr ? [`    printf '%s\\n' '${opts.addStderr}' >&2`] : []),
      ...(opts.addExit ? [`    exit ${opts.addExit}`] : []),
      "    ;;",
      '  *"bot chats"*)',
      "    sid=chief-home-session",
      '    case " $* " in *"--bot Atlas"*) sid=atlas-home-session ;; esac',
      `    printf '{"ok":true,"result":{"chats":[{"id":"%s","home":true,"homeOf":"owner","closed":false}]}}\\n' "$sid"`,
      ...(opts.chatsStderr ? [`    printf '%s\\n' '${opts.chatsStderr}' >&2`] : []),
      ...(opts.chatsExit ? [`    exit ${opts.chatsExit}`] : []),
      "    ;;",
      '  *"bot list"*)',
      `    printf '%s\\n' '${botsReply}'`,
      "    ;;",
      "  *)",
      `    printf '%s\\n' '{"ok":true,"result":{"items":[]}}'`,
      "    ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(cli, 0o755);
  return { cli, argsFile };
}

/**
 * A fake `orca` whose first `bot list` call is slow, so a test can save a card while a board
 * read is still in flight. It records every call, like writeFakeOrca.
 */
async function writeSlowListOrca(
  dir: string,
): Promise<{ cli: string; argsFile: string; startedFile: string }> {
  const argsFile = join(dir, "orca-args.txt");
  const counterFile = join(dir, "list-count.txt");
  const startedFile = join(dir, "list-started.txt");
  await writeFile(argsFile, "");
  await writeFile(counterFile, "0");
  const cli = join(dir, "fake-orca");
  await writeFile(
    cli,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> '${argsFile}'`,
      `printf '%s\\n' '---' >> '${argsFile}'`,
      'case " $* " in',
      '  *" item add "*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "chief-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      `    printf '%s\\n' '${created(777)}'`,
      "    ;;",
      '  *"bot chats"*)',
      `    printf '%s\\n' '{"ok":true,"result":{"chats":[{"id":"chief-home-session","home":true,"homeOf":"owner","closed":false}]}}'`,
      "    ;;",
      '  *"bot list"*)',
      `    n=$(cat '${counterFile}' 2>/dev/null || echo 0)`,
      "    n=$((n + 1))",
      `    printf '%s' "$n" > '${counterFile}'`,
      '    if [ "$n" = "1" ]; then',
      `      touch '${startedFile}'`,
      "      sleep 3",
      `      printf '%s\\n' '{"ok":true,"result":{"bots":[{"name":"atlas"}]}}'`,
      "    else",
      `      printf '%s\\n' '{"ok":true,"result":{"bots":[]}}'`,
      "    fi",
      "    ;;",
      "  *)",
      `    printf '%s\\n' '{"ok":true,"result":{"items":[]}}'`,
      "    ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(cli, 0o755);
  return { cli, argsFile, startedFile };
}

/**
 * A fake `orca` whose item list gains an item once `item add` has run, while the add reply
 * itself stays unreadable (exit 0, ok envelope, no number) for the uncertain-save test.
 */
async function writeMaybeSavedOrca(dir: string): Promise<{ cli: string }> {
  const addedFile = join(dir, "added.txt");
  const cli = join(dir, "fake-orca");
  const item = {
    uid: "itm_maybe",
    number: 880,
    owner: { name: "Chief" },
    title: "Maybe saved",
    status: "planned",
    links: [],
    lastActivityAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    closedAt: null,
  };
  const withItem = JSON.stringify({ ok: true, result: { items: [item] } });
  const withoutItem = JSON.stringify({ ok: true, result: { items: [] } });
  await writeFile(
    cli,
    [
      "#!/bin/sh",
      'case " $* " in',
      '  *" item add "*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "chief-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      `    touch '${addedFile}'`,
      `    printf '%s\\n' '{"ok":true,"result":{}}'`,
      "    ;;",
      '  *"bot chats"*)',
      `    printf '%s\\n' '{"ok":true,"result":{"chats":[{"id":"chief-home-session","home":true,"homeOf":"owner","closed":false}]}}'`,
      "    ;;",
      '  *"bot list"*)',
      `    printf '%s\\n' '{"ok":true,"result":{"bots":[{"name":"Chief"}]}}'`,
      "    ;;",
      "  *)",
      `    if [ -f '${addedFile}' ]; then`,
      `      printf '%s\\n' '${withItem}'`,
      "    else",
      `      printf '%s\\n' '${withoutItem}'`,
      "    fi",
      "    ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(cli, 0o755);
  return { cli };
}

/**
 * A fake `orca` whose first item add hangs: with `firstPrintsSuccess` it prints the created
 * reply first, otherwise it prints nothing. Later item adds answer at once. Records every call.
 */
async function writeHangingAddOrca(
  dir: string,
  opts: { firstPrintsSuccess: boolean },
): Promise<{ cli: string; argsFile: string; addCount: () => Promise<number> }> {
  const argsFile = join(dir, "orca-args.txt");
  const counterFile = join(dir, "add-count.txt");
  await writeFile(argsFile, "");
  await writeFile(counterFile, "0");
  const cli = join(dir, "fake-orca");
  await writeFile(
    cli,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> '${argsFile}'`,
      `printf '%s\\n' '---' >> '${argsFile}'`,
      'case " $* " in',
      '  *" item add "*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "chief-home-session" ] || [ "$ORCA_AGENT_SESSION_ID" = "atlas-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      `    n=$(cat '${counterFile}' 2>/dev/null || echo 0)`,
      "    n=$((n + 1))",
      `    printf '%s' "$n" > '${counterFile}'`,
      '    if [ "$n" = "1" ]; then',
      ...(opts.firstPrintsSuccess ? [`    printf '%s\\n' '${created(777)}'`] : []),
      "      sleep 10",
      "    fi",
      `    printf '%s\\n' '${created(777)}'`,
      "    ;;",
      '  *"bot chats"*)',
      "    sid=chief-home-session",
      '    case " $* " in *"--bot Atlas"*) sid=atlas-home-session ;; esac',
      `    printf '{"ok":true,"result":{"chats":[{"id":"%s","home":true,"homeOf":"owner","closed":false}]}}\\n' "$sid"`,
      "    ;;",
      '  *"bot list"*)',
      `    printf '%s\\n' '{"ok":true,"result":{"bots":[{"name":"Chief"},{"name":"Atlas"}]}}'`,
      "    ;;",
      "  *)",
      `    printf '%s\\n' '{"ok":true,"result":{"items":[]}}'`,
      "    ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(cli, 0o755);
  return {
    cli,
    argsFile,
    addCount: async () =>
      Number.parseInt(await readFile(counterFile, "utf8").catch(() => "0"), 10) || 0,
  };
}

async function waitForFile(path: string, timeoutMs = 8_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      await readFile(path, "utf8");
      return;
    } catch {
      await Bun.sleep(20);
    }
  }
  throw new Error(`timed out waiting for ${path}`);
}

function argBlocks(text: string): string[][] {
  return text
    .split("---\n")
    .map((block) => block.split("\n").filter(Boolean))
    .filter((block) => block.length > 0);
}

describe("POST /api/items with a stubbed orca executable", () => {
  test("validates, creates Chief's item, and falls back when the wake file is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });

      const blank = await postCard(board, { title: "   ", details: "x" });
      expect(blank.status).toBe(400);
      expect(JSON.parse(blank.body)).toEqual({ ok: false, error: expect.any(String) });

      const noTitle = await postCard(board, { details: "x" });
      expect(noTitle.status).toBe(400);

      const saved = await postCard(board, {
        title: "  Made up title  ",
        details: "**Bold** details",
      });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body)).toEqual({
        ok: true,
        number: 777,
        title: "Made up title",
        woken: false,
        bot: "Chief",
      });

      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blocks).toHaveLength(2);
      expect(blocks[0]).toEqual(["bot", "chats", "--bot", "Chief", "--json"]);
      expect(blocks[1]).toEqual([
        "bot",
        "item",
        "add",
        "--title",
        "Made up title",
        "--description",
        "**Bold** details",
        "--done-means",
        CHIEF_DONE_MEANS,
        "--for",
        "bot:Chief",
        "--json",
      ]);

      const evil = await postCard(
        board,
        { title: "Made up title", details: "" },
        { host: `evil.example:${board.port}` },
      );
      expect(evil.status).toBe(403);
      // The rejected request never reached the CLI.
      expect(argBlocks(await readFile(argsFile, "utf8"))).toHaveLength(2);

      const foreign = await postCard(
        board,
        { title: "Made up title", details: "" },
        { origin: "https://evil.example" },
      );
      expect(foreign.status).toBe(403);

      const plain = await postCard(
        board,
        { title: "Made up title", details: "" },
        { contentType: "text/plain" },
      );
      expect(plain.status).toBe(415);
      // Neither rejected request reached the CLI.
      expect(argBlocks(await readFile(argsFile, "utf8"))).toHaveLength(2);

      const sameOrigin = await postCard(
        board,
        { title: "Same origin card", details: "" },
        { origin: `http://127.0.0.1:${board.port}` },
      );
      expect(sameOrigin.status).toBe(201);
      expect(JSON.parse(sameOrigin.body).ok).toBe(true);

      const withCharset = await postCard(
        board,
        { title: "Charset card", details: "" },
        { contentType: "application/json; charset=utf-8" },
      );
      expect(withCharset.status).toBe(201);
      expect(argBlocks(await readFile(argsFile, "utf8"))).toHaveLength(6);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("POSTs the wake JSON to the stub at the wake-url file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    const seen: unknown[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null));
        return new Response(null, { status: 200 });
      },
    });
    try {
      const { cli } = await writeFakeOrca(dir);
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake\n`);
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: wakeFile,
      });
      const saved = await postCard(board, { title: "Wake me", details: "" });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body)).toEqual({
        ok: true,
        number: 777,
        title: "Wake me",
        woken: true,
        bot: "Chief",
      });
      expect(seen).toEqual([{ bot: "Chief", number: 777, title: "Wake me" }]);
      expect(saved.body).not.toContain("fake-wake");
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a failed wake POST still saves the card", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("no", { status: 500 }),
    });
    try {
      const { cli } = await writeFakeOrca(dir);
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake`);
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: wakeFile,
      });
      const saved = await postCard(board, { title: "Still saved", details: "body" });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body)).toEqual({
        ok: true,
        number: 777,
        title: "Still saved",
        woken: false,
        bot: "Chief",
      });
      expect(saved.body).not.toContain("fake-wake");
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("exit 0 without a number warns the card may already have been saved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const { cli } = await writeFakeOrca(dir, {
        addReply: JSON.stringify({ ok: true, result: {} }),
      });
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const saved = await postCard(board, { title: "Maybe saved", details: "" });
      expect(saved.status).toBe(502);
      expect(JSON.parse(saved.body)).toEqual({
        ok: false,
        error: "This card may already have been saved. Check the board before trying again.",
        code: "uncertain",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an uncertain save invalidates the cached list and never wakes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    let hits = 0;
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        hits++;
        return new Response(null, { status: 200 });
      },
    });
    try {
      const { cli } = await writeMaybeSavedOrca(dir);
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake`);
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: wakeFile,
      });
      const host = `127.0.0.1:${board.port}`;
      const before = JSON.parse(
        (await httpRequest(board.port, "GET", "/api/items", undefined, host)).body,
      );
      expect(before.ok).toBe(true);
      expect(before.items).toHaveLength(0);

      const saved = await postCard(board, { title: "Maybe saved", details: "" });
      expect(saved.status).toBe(502);
      expect(JSON.parse(saved.body)).toEqual({
        ok: false,
        error: "This card may already have been saved. Check the board before trying again.",
        code: "uncertain",
      });
      expect(hits).toBe(0);

      // Immediately after, inside the old cache window: the pre-save read must not be served.
      const after = JSON.parse(
        (await httpRequest(board.port, "GET", "/api/items", undefined, host)).body,
      );
      expect(after.ok).toBe(true);
      expect(after.items).toHaveLength(1);
      expect(after.items[0].title).toBe("Maybe saved");
      expect(after.items[0].owner).toBe("Chief");
      expect(after.items[0].number).toBe(880);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a timed-out write with success output is remembered as uncertain and never writes twice", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    const seen: unknown[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null));
        return new Response(null, { status: 200 });
      },
    });
    try {
      const { cli, addCount } = await writeHangingAddOrca(dir, { firstPrintsSuccess: true });
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake`);
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: wakeFile,
        ORCA_CLI_TIMEOUT_MS: "500",
      });
      const payload = {
        title: "Hanging save",
        details: "",
        bot: "Atlas",
        doneMeans: "Atlas ships it",
        idempotencyKey: "hang-success-key",
      };
      const first = await postCard(board, payload);
      expect(first.status).toBe(502);
      expect(JSON.parse(first.body)).toEqual({
        ok: false,
        error: "This card may already have been saved. Check the board before trying again.",
        code: "uncertain",
      });
      expect(await addCount()).toBe(1);

      const retry = await postCard(board, payload);
      expect(retry.status).toBe(502);
      expect(JSON.parse(retry.body)).toEqual(JSON.parse(first.body));
      // The retry repeated the uncertain outcome: no second item, no wake.
      expect(await addCount()).toBe(1);
      expect(seen).toEqual([]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a timed-out write with no output is a definite failure the same key may retry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    const seen: unknown[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null));
        return new Response(null, { status: 200 });
      },
    });
    try {
      const { cli, addCount } = await writeHangingAddOrca(dir, { firstPrintsSuccess: false });
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake`);
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: wakeFile,
        ORCA_CLI_TIMEOUT_MS: "500",
      });
      const payload = {
        title: "Silent hang save",
        details: "",
        bot: "Atlas",
        doneMeans: "Atlas ships it",
        idempotencyKey: "hang-silent-key",
      };
      const first = await postCard(board, payload);
      expect(first.status).toBe(502);
      expect(JSON.parse(first.body)).toEqual({
        ok: false,
        error: "Could not save the card. Try again.",
      });
      expect(await addCount()).toBe(1);

      const retry = await postCard(board, payload);
      expect(retry.status).toBe(201);
      expect(JSON.parse(retry.body)).toEqual({
        ok: true,
        number: 777,
        title: "Silent hang save",
        woken: true,
        bot: "Atlas",
      });
      // Nothing was remembered, so the retry wrote for real: one more add, one Atlas wake.
      expect(await addCount()).toBe(2);
      expect(seen).toEqual([{ bot: "Atlas", number: 777, title: "Silent hang save" }]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a non-zero CLI exit stays a definite failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const { cli } = await writeFakeOrca(dir, {
        addReply: JSON.stringify({ ok: false, error: { message: "nope" } }),
        addExit: 1,
      });
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const saved = await postCard(board, { title: "Not saved", details: "" });
      expect(saved.status).toBe(502);
      expect(JSON.parse(saved.body)).toEqual({
        ok: false,
        error: "Could not save the card. Try again.",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a creation failure logs the CLI stderr while the client error stays generic", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const { cli } = await writeFakeOrca(dir, {
        addReply: "{}",
        addExit: 1,
        addStderr: "  stub CLI boom  ",
      });
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const saved = await postCard(board, { title: "Not saved", details: "" });
      expect(saved.status).toBe(502);
      expect(JSON.parse(saved.body)).toEqual({
        ok: false,
        error: "Could not save the card. Try again.",
      });
      expect(saved.body).not.toContain("stub CLI boom");
      const expected =
        "[orca-board] Could not create the new card item (item add, exit 1). stub CLI boom";
      const deadline = Date.now() + 5_000;
      while (!board.stderrText().includes(expected) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(board.stderrText()).toContain(expected);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a creation failure log line is single-line and carries no session, URL, title or details", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const { cli } = await writeFakeOrca(dir, {
        addReply: "{}",
        addExit: 1,
        addStderr:
          "boom chief-home-session http://wake.example/secret MadeUpTitle madeupdetails\nforged log line",
      });
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const saved = await postCard(board, { title: "MadeUpTitle", details: "madeupdetails" });
      expect(saved.status).toBe(502);
      expect(JSON.parse(saved.body)).toEqual({
        ok: false,
        error: "Could not save the card. Try again.",
      });
      for (const secret of ["chief-home-session", "wake.example", "MadeUpTitle", "madeupdetails"]) {
        expect(saved.body).not.toContain(secret);
      }
      const expected =
        "[orca-board] Could not create the new card item (item add, exit 1). boom [redacted] [url] [redacted] [redacted] forged log line";
      const deadline = Date.now() + 5_000;
      while (!board.stderrText().includes(expected) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      const log = board.stderrText();
      expect(log).toContain(expected);
      const line = log.split("\n").find((l) => l.includes("Could not create the new card item"));
      expect(line).toBe(expected);
      for (const secret of ["chief-home-session", "wake.example", "MadeUpTitle", "madeupdetails"]) {
        expect(log).not.toContain(secret);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a chat lookup failure logs its stage and exit code, sanitized", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const { cli } = await writeFakeOrca(dir, {
        chatsExit: 2,
        chatsStderr: "chats boom http://x.test/y",
      });
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const saved = await postCard(board, { title: "Lookup fails", details: "" });
      expect(saved.status).toBe(502);
      expect(JSON.parse(saved.body)).toEqual({
        ok: false,
        error: "Could not save the card. Try again.",
      });
      expect(saved.body).not.toContain("chats boom");
      const expected =
        "[orca-board] Could not create the new card item (chat lookup, exit 2). chats boom [url]";
      const deadline = Date.now() + 5_000;
      while (!board.stderrText().includes(expected) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(board.stderrText()).toContain(expected);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a spawn failure logs only the spawn stage and safe code, no path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const board = await startBoard({
        ORCA_CLI: "/nonexistent/orca-board-spawn-probe",
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const saved = await postCard(board, { title: "Spawn fails", details: "" });
      expect(saved.status).toBe(502);
      expect(JSON.parse(saved.body)).toEqual({
        ok: false,
        error: "Could not save the card. Try again.",
      });
      const deadline = Date.now() + 5_000;
      while (!board.stderrText().includes("(spawn)") && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      const log = board.stderrText();
      expect(log).toContain("[orca-board] Could not create the new card item (spawn).");
      expect(log).not.toContain("/nonexistent");
      expect(log).not.toContain("ORCA_AGENT_SESSION_ID");
      expect(saved.body).not.toContain("/nonexistent");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a save during an in-flight read stops that read filling the cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const { cli, argsFile, startedFile } = await writeSlowListOrca(dir);
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const host = `127.0.0.1:${board.port}`;
      const firstGet = httpRequest(board.port, "GET", "/api/items", undefined, host);
      await waitForFile(startedFile);
      const saved = await postCard(board, { title: "Saved mid-read", details: "" });
      expect(saved.status).toBe(201);
      const first = await firstGet;
      expect(first.status).toBe(200);
      const second = await httpRequest(board.port, "GET", "/api/items", undefined, host);
      expect(second.status).toBe(200);
      const listBlocks = argBlocks(await readFile(argsFile, "utf8")).filter(
        (block) => block[0] === "bot" && block[1] === "list",
      );
      // A second bot list means the pre-save read never repopulated the cache.
      expect(listBlocks).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a chosen-bot save lands on that bot, wakes only that bot, and reports the recipient", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    const seen: unknown[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null));
        return new Response(null, { status: 200 });
      },
    });
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake\n`);
      const board = await startBoard({ ORCA_CLI: cli, ORCA_BOARD_WAKE_URL_FILE: wakeFile });
      const saved = await postCard(board, {
        title: "Atlas card",
        details: "for Atlas",
        bot: "Atlas",
        doneMeans: "  Atlas ships it  ",
      });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body)).toEqual({
        ok: true,
        number: 777,
        title: "Atlas card",
        woken: true,
        bot: "Atlas",
      });
      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blocks).toEqual([
        ["bot", "list", "--json"],
        ["bot", "chats", "--bot", "Atlas", "--json"],
        [
          "bot",
          "item",
          "add",
          "--title",
          "Atlas card",
          "--description",
          "for Atlas",
          "--done-means",
          "Atlas ships it",
          "--for",
          "bot:Atlas",
          "--json",
        ],
      ]);
      // Exactly one wake went out, to Atlas. No wake went to Chief.
      expect(seen).toEqual([{ bot: "Atlas", number: 777, title: "Atlas card" }]);
      expect(saved.body).not.toContain("fake-wake");
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an unknown bot is refused with no item and no wake", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    const seen: unknown[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null));
        return new Response(null, { status: 200 });
      },
    });
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake`);
      const board = await startBoard({ ORCA_CLI: cli, ORCA_BOARD_WAKE_URL_FILE: wakeFile });
      const refused = await postCard(board, {
        title: "Nope card",
        details: "",
        bot: "Nope",
        doneMeans: "whatever",
      });
      expect(refused.status).toBe(400);
      expect(JSON.parse(refused.body)).toEqual({
        ok: false,
        error: "That bot is not available.",
      });
      // The bot list was read, but no chat lookup and no item add ran, and nothing woke.
      expect(argBlocks(await readFile(argsFile, "utf8"))).toEqual([["bot", "list", "--json"]]);
      expect(seen).toEqual([]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a retried save with the same key makes one item and sends one wake", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    const seen: unknown[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null));
        return new Response(null, { status: 200 });
      },
    });
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake`);
      const board = await startBoard({ ORCA_CLI: cli, ORCA_BOARD_WAKE_URL_FILE: wakeFile });
      const payload = {
        title: "Keyed card",
        details: "",
        bot: "Atlas",
        doneMeans: "Atlas ships it",
        idempotencyKey: "save-key-1",
      };
      // Two identical saves at once join one flight; a third after it repeats the outcome.
      const [first, second] = await Promise.all([
        postCard(board, payload),
        postCard(board, payload),
      ]);
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(JSON.parse(second.body)).toEqual(JSON.parse(first.body));
      const third = await postCard(board, payload);
      expect(third.status).toBe(201);
      expect(JSON.parse(third.body)).toEqual(JSON.parse(first.body));
      const adds = argBlocks(await readFile(argsFile, "utf8")).filter(
        (block) => block[0] === "bot" && block[1] === "item",
      );
      expect(adds).toHaveLength(1);
      expect(seen).toEqual([{ bot: "Atlas", number: 777, title: "Keyed card" }]);

      // The same key with different fields is refused, with no new item and no new wake.
      const clash = await postCard(board, { ...payload, title: "Other card" });
      expect(clash.status).toBe(409);
      expect(JSON.parse(clash.body).ok).toBe(false);
      expect(
        argBlocks(await readFile(argsFile, "utf8")).filter(
          (block) => block[0] === "bot" && block[1] === "item",
        ),
      ).toHaveLength(1);
      expect(seen).toHaveLength(1);

      // Without a key, the same save runs fresh again, as saves always have.
      const { idempotencyKey: _key, ...keyless } = payload;
      const unkeyed = await postCard(board, keyless);
      expect(unkeyed.status).toBe(201);
      expect(
        argBlocks(await readFile(argsFile, "utf8")).filter(
          (block) => block[0] === "bot" && block[1] === "item",
        ),
      ).toHaveLength(2);
      expect(seen).toHaveLength(2);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a chosen-bot save with no wake file still saves for that bot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const saved = await postCard(board, {
        title: "Quiet Atlas card",
        details: "",
        bot: "Atlas",
        doneMeans: "Atlas ships it",
      });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body)).toEqual({
        ok: true,
        number: 777,
        title: "Quiet Atlas card",
        woken: false,
        bot: "Atlas",
      });
      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blocks[2]).toContain("bot:Atlas");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/items in fixture mode", () => {
  test("saves a stubbed Chief card with no wake file and shows it on the board", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const board = await startBoard({
        ORCA_BOARD_FIXTURE: "fixtures/items.json",
        // A CLI that cannot run proves fixture mode never calls it.
        ORCA_CLI: "/nonexistent/orca",
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const saved = await postCard(board, { title: "Fixture card", details: "- one" });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body)).toEqual({
        ok: true,
        number: 999,
        title: "Fixture card",
        woken: false,
        bot: "Chief",
      });

      const list = JSON.parse(
        (await httpRequest(board.port, "GET", "/api/items", undefined, `127.0.0.1:${board.port}`))
          .body,
      );
      const card = list.items.find((i: { title: string }) => i.title === "Fixture card");
      expect(card).toBeDefined();
      expect(card.owner).toBe("Chief");
      expect(card.number).toBe(999);
      expect(card.status).toBe("planned");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a fixture save never reads or calls the wake URL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    let hits = 0;
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        hits++;
        return new Response(null, { status: 200 });
      },
    });
    try {
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake`);
      const board = await startBoard({
        ORCA_BOARD_FIXTURE: "fixtures/items.json",
        ORCA_CLI: "/nonexistent/orca",
        ORCA_BOARD_WAKE_URL_FILE: wakeFile,
      });
      const saved = await postCard(board, { title: "Quiet fixture card", details: "" });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body).woken).toBe(false);
      expect(hits).toBe(0);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the detail route serves a fixture-created card with its markdown details", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const board = await startBoard({
        ORCA_BOARD_FIXTURE: "fixtures/items.json",
        ORCA_CLI: "/nonexistent/orca",
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const host = `127.0.0.1:${board.port}`;
      const details = "**Bold** fixture details\n\n- one\n- two";
      const saved = await postCard(board, { title: "Detail card", details });
      expect(saved.status).toBe(201);

      const list = JSON.parse(
        (await httpRequest(board.port, "GET", "/api/items", undefined, host)).body,
      );
      const card = list.items.find((i: { title: string }) => i.title === "Detail card");
      expect(card).toBeDefined();

      const detail = await httpRequest(board.port, "GET", `/api/items/${card.id}`, undefined, host);
      expect(detail.status).toBe(200);
      const body = JSON.parse(detail.body);
      expect(body.ok).toBe(true);
      expect(body.item.title).toBe("Detail card");
      expect(body.item.owner).toBe("Chief");
      expect(body.item.statusLabel).toBe("Planned");
      expect(body.item.doneMeans).toBe(CHIEF_DONE_MEANS);
      expect(body.item.description).toBe(details);

      const unknown = await httpRequest(board.port, "GET", "/api/items/itm_999", undefined, host);
      expect(unknown.status).toBe(404);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a fixture save for a chosen bot carries that owner and done-means, and refuses an unknown bot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const board = await startBoard({
        ORCA_BOARD_FIXTURE: "fixtures/items.json",
        ORCA_CLI: "/nonexistent/orca",
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const refused = await postCard(board, {
        title: "Nope fixture card",
        details: "",
        bot: "Nope",
      });
      expect(refused.status).toBe(400);
      expect(JSON.parse(refused.body)).toEqual({
        ok: false,
        error: "That bot is not available.",
      });

      const saved = await postCard(board, {
        title: "Atlas fixture card",
        details: "",
        bot: "atlas",
        doneMeans: "  Atlas ships it  ",
        idempotencyKey: "fixture-save-1",
      });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body)).toEqual({
        ok: true,
        number: 999,
        title: "Atlas fixture card",
        woken: false,
        bot: "atlas",
      });

      // A retry with the same key repeats the outcome and makes no second fixture card.
      const retried = await postCard(board, {
        title: "Atlas fixture card",
        details: "",
        bot: "atlas",
        doneMeans: "  Atlas ships it  ",
        idempotencyKey: "fixture-save-1",
      });
      expect(retried.status).toBe(201);
      expect(JSON.parse(retried.body)).toEqual(JSON.parse(saved.body));

      const host = `127.0.0.1:${board.port}`;
      const list = JSON.parse(
        (await httpRequest(board.port, "GET", "/api/items", undefined, host)).body,
      );
      const matches = list.items.filter((i: { title: string }) => i.title === "Atlas fixture card");
      expect(matches).toHaveLength(1);
      expect(matches[0].owner).toBe("atlas");
      expect(matches[0].doneMeans).toBe("Atlas ships it");

      const detail = await httpRequest(
        board.port,
        "GET",
        `/api/items/${matches[0].id}`,
        undefined,
        host,
      );
      expect(detail.status).toBe(200);
      expect(JSON.parse(detail.body).item.owner).toBe("atlas");
      expect(JSON.parse(detail.body).item.doneMeans).toBe("Atlas ships it");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
