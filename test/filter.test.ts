import { describe, expect, test } from "bun:test";
import {
  ALL_BOTS,
  chipsToBots,
  initialBots,
  parseBotParam,
  parseStoredBots,
  withBotParam,
} from "../src/filter";

describe("parseBotParam", () => {
  test("reads a comma list of bots", () => {
    expect(parseBotParam("?bot=atlas,nova")).toEqual(["atlas", "nova"]);
  });

  test("still reads the old single-bot link", () => {
    expect(parseBotParam("?bot=atlas")).toEqual(["atlas"]);
  });

  test("reads an encoded comma the same as a plain one", () => {
    expect(parseBotParam("?bot=atlas%2Cnova")).toEqual(["atlas", "nova"]);
  });

  test("drops blanks and repeats", () => {
    expect(parseBotParam("?bot=atlas,,%20nova%20,atlas,")).toEqual(["atlas", "nova"]);
  });

  test.each([[""], ["?other=1"], ["?bot="], ["?bot=,"]])("%p has no bot filter", (search) => {
    expect(parseBotParam(search)).toBeNull();
  });
});

describe("parseStoredBots", () => {
  test("reads a saved list of bots", () => {
    expect(parseStoredBots('["atlas","nova"]')).toEqual(["atlas", "nova"]);
  });

  test("reads a saved All as an empty list", () => {
    expect(parseStoredBots("[]")).toEqual([]);
  });

  test("keeps only usable names", () => {
    expect(parseStoredBots('["atlas", 7, null, " ", "atlas", " nova "]')).toEqual([
      "atlas",
      "nova",
    ]);
  });

  test.each([[null], [""], ["nope"], ['"atlas"'], ["{}"]])("%p is no saved choice", (raw) => {
    expect(parseStoredBots(raw)).toBeNull();
  });
});

describe("initialBots", () => {
  test("the URL wins over the saved choice", () => {
    expect(initialBots("?bot=nova", '["atlas"]')).toEqual(["nova"]);
  });

  test("falls back to the saved choice", () => {
    expect(initialBots("", '["atlas","quill"]')).toEqual(["atlas", "quill"]);
  });

  test("shows every bot when neither has a choice", () => {
    expect(initialBots("", null)).toEqual([]);
    expect(initialBots("?bot=", "broken")).toEqual([]);
  });
});

describe("withBotParam", () => {
  test("writes the bots as a plain comma list and keeps other params", () => {
    expect(withBotParam("?x=1", ["atlas", "nova"])).toBe("?x=1&bot=atlas,nova");
  });

  test("replaces an old single-bot param", () => {
    expect(withBotParam("?bot=atlas", ["nova"])).toBe("?bot=nova");
  });

  test("removes the param for All", () => {
    expect(withBotParam("?bot=atlas&x=1", [])).toBe("?x=1");
    expect(withBotParam("?bot=atlas", [])).toBe("");
  });

  test("round-trips through parseBotParam", () => {
    const names = ["atlas", "night owl", "a&b"];
    expect(parseBotParam(withBotParam("", names))).toEqual(names);
  });
});

describe("chipsToBots", () => {
  test("pressing a bot while All is on picks just that bot", () => {
    expect(chipsToBots([], [ALL_BOTS, "nova"])).toEqual(["nova"]);
  });

  test("pressing more bots adds them", () => {
    expect(chipsToBots(["nova"], ["atlas", "nova"])).toEqual(["atlas", "nova"]);
  });

  test("pressing All clears the choice", () => {
    expect(chipsToBots(["atlas", "nova"], [ALL_BOTS, "atlas", "nova"])).toEqual([]);
  });

  test("unpressing the last bot, or All itself, leaves All on", () => {
    expect(chipsToBots(["nova"], [])).toEqual([]);
    expect(chipsToBots([], [])).toEqual([]);
  });
});
