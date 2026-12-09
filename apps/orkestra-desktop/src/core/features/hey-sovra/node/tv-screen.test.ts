import { describe, expect, it, vi } from "vitest";
import {
  extractScreenTarget,
  findTvNode,
  HeySovraEcosystemActions,
  parseTvUiNodes,
  type EcosystemExecFile,
} from "./ecosystem-actions";
import { matchFastPath } from "./fast-path-router";

const ADB = "/opt/homebrew/bin/adb";

/** 2 satır × 4 kutuluk Google TV benzeri ekran; ok tuşları odağı taşır. */
function fakeGridTv(labels: string[][]) {
  let row = 0;
  let col = 0;
  const pressed: string[] = [];
  const xml = () => {
    const nodes = labels
      .flatMap((r, ri) =>
        r.map((label, ci) => {
          const x1 = 100 + ci * 300;
          const y1 = 200 + ri * 250;
          const focused = ri === row && ci === col;
          return `<node index="0" text="" content-desc="${label}" focusable="true" focused="${focused}" bounds="[${x1},${y1}][${
            x1 + 260
          },${y1 + 200}]" />`;
        })
      )
      .join("");
    return `<?xml version='1.0' ?><hierarchy rotation="0">${nodes}</hierarchy>`;
  };
  const execFile = vi.fn<EcosystemExecFile>(async (_file, args) => {
    const cmd = args.slice(2).join(" ");
    const ok = (stdout: string) => ({
      ok: true,
      stdout,
      stderr: "",
      exitCode: 0,
    });
    if (cmd === "get-state") return ok("device\n");
    if (cmd.includes("dumpsys power")) return ok("mWakefulness=Awake\n");
    if (cmd.includes("uiautomator dump")) return ok(xml());
    if (cmd.startsWith("shell input keyevent")) {
      for (const key of args.slice(5)) {
        pressed.push(key);
        if (key === "KEYCODE_DPAD_RIGHT")
          col = Math.min(col + 1, (labels[row]?.length ?? 1) - 1);
        if (key === "KEYCODE_DPAD_LEFT") col = Math.max(col - 1, 0);
        if (key === "KEYCODE_DPAD_DOWN")
          row = Math.min(row + 1, labels.length - 1);
        if (key === "KEYCODE_DPAD_UP") row = Math.max(row - 1, 0);
      }
      return ok("");
    }
    if (cmd.includes("screencap"))
      return ok(Buffer.alloc(3000, 1).toString("base64"));
    return ok("");
  });
  return { execFile, pressed, focus: () => [row, col] as const };
}

function makeActions(
  execFile: EcosystemExecFile,
  tvVision?: { ask: (p: string) => Promise<string> }
) {
  return new HeySovraEcosystemActions({
    execFile,
    sleep: async () => {},
    resolveBinary: (name) => (name === "adb" ? ADB : null),
    ...(tvVision ? { tvVision: { ask: (p: string) => tvVision.ask(p) } } : {}),
  });
}

describe("TV ekranını okuma", () => {
  it("uiautomator çıktısından yazıları, konumları ve odağı çıkarır", () => {
    const nodes = parseTvUiNodes(
      '<node text="" content-desc="S Sport Plus" focused="true" focusable="true" bounds="[10,20][110,120]" /><node text="Şimdi değil" content-desc="" focused="false" clickable="true" bounds="[0,0][50,50]" />'
    );
    expect(nodes).toHaveLength(2);
    expect(nodes[0]).toMatchObject({
      label: "S Sport Plus",
      focused: true,
      x1: 10,
      y2: 120,
    });
    expect(nodes[1]).toMatchObject({ norm: "simdi degil", focusable: true });
  });

  it("cümleden basılacak hedefi ayıklar", () => {
    expect(extractScreenTarget("şimdi değil'e bas")).toBe("simdi degil");
    expect(extractScreenTarget("devam et yazısına tıkla")).toBe("devam et");
    expect(extractScreenTarget("ekrandaki House'u aç")).toBe("house");
    expect(extractScreenTarget("buraya tıkla")).toBe("");
  });

  it("hedefi bulanık eşleştirir", () => {
    const nodes = parseTvUiNodes(
      '<node content-desc="House - 1. Sezon" focused="false" focusable="true" bounds="[0,0][9,9]" /><node content-desc="S Sport Plus" focused="false" focusable="true" bounds="[0,0][9,9]" />'
    );
    expect(findTvNode(nodes, "house")?.label).toBe("House - 1. Sezon");
    expect(findTvNode(nodes, "s sport")?.label).toBe("S Sport Plus");
    expect(findTvNode(nodes, "netflix")).toBeNull();
  });
});

describe("TV ekran komutu (screen)", () => {
  it("odağı oklarla hedefe taşıyıp seçer, yapay zekâya gitmez", async () => {
    const tv = fakeGridTv([
      ["Netflix", "YouTube", "S Sport Plus", "Exxen"],
      ["House - 1. Sezon", "Şimdi değil", "Devam et", "Ayarlar"],
    ]);
    const ask = vi.fn(async () => "{}");
    const res = await makeActions(tv.execFile, { ask }).tvControl({
      action: "screen",
      query: "devam et yazısına bas",
    });
    expect(res.ok).toBe(true);
    expect(res.data?.["via"]).toBe("ui");
    expect(tv.focus()).toEqual([1, 2]);
    expect(tv.pressed.at(-1)).toBe("KEYCODE_DPAD_CENTER");
    expect(ask).not.toHaveBeenCalled();
  });

  it("ekranda yazı yoksa görüntüyü modele gösterip verdiği tuşlara basar", async () => {
    const tv = fakeGridTv([["A", "B"]]);
    const ask = vi.fn(
      async () =>
        'Tamam: {"keys":["down","down","ok"],"say":"Canlı yayın açıldı","done":true}'
    );
    const res = await makeActions(tv.execFile, { ask }).tvControl({
      action: "screen",
      query: "canlı yayına gir",
    });
    expect(res).toMatchObject({ ok: true, summary: "Canlı yayın açıldı" });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(tv.pressed).toEqual([
      "KEYCODE_DPAD_DOWN",
      "KEYCODE_DPAD_DOWN",
      "KEYCODE_DPAD_CENTER",
    ]);
  });

  it('"buraya tıkla" seçili öğeye basar', async () => {
    const tv = fakeGridTv([["A"]]);
    const res = await makeActions(tv.execFile).tvControl({
      action: "screen",
      query: "buraya tıkla",
    });
    expect(res.ok).toBe(true);
    expect(tv.pressed).toEqual(["KEYCODE_DPAD_CENTER"]);
  });

  it("kanala benzemeyen bilinmeyen adı önce ekranda arar", async () => {
    const tv = fakeGridTv([["Netflix", "House - 1. Sezon"]]);
    const res = await makeActions(tv.execFile).tvControl({
      action: "channel",
      query: "house",
    });
    expect(res.ok).toBe(true);
    expect(tv.focus()).toEqual([0, 1]);
  });
});

describe("ekran komutlarının hızlı yolu", () => {
  const tvCall = (userText: string) => {
    const res = matchFastPath({
      userText,
      channel: "mobile",
      tvMode: true,
      tvChannelNames: [],
    });
    return res?.kind === "action_call" ? res.actionCall.args : null;
  };

  it("düğmeye basma cümlelerini ekran komutuna çevirir", () => {
    expect(tvCall("şimdi değil'e bas")).toEqual({
      action: "screen",
      query: "simdi degil e bas",
    });
    expect(tvCall("devam et yazısına tıkla")?.["action"]).toBe("screen");
    expect(tvCall("S Sport'ta canlı yayını aç")?.["action"]).toBe("screen");
    expect(tvCall("ekranda ne var")).toEqual({ action: "screen_describe" });
  });

  it("eski kumanda komutlarını bozmaz", () => {
    expect(tvCall("tamam")).toEqual({ action: "ok" });
    expect(tvCall("bas")).toEqual({ action: "ok" });
    expect(tvCall("aşağı")).toEqual({ action: "down" });
    expect(tvCall("devam et")).toEqual({ action: "play" });
  });
});

describe("Google TV gibi odağı sabit, satırları kayan ekran", () => {
  it("odak aynı yerde kalsa da satır kaydıkça hedefe ulaşır", async () => {
    // Odak her zaman sol üst kutuda; ok tuşları satırları/sütunları kaydırır.
    const grid = [
      ["Manifesto", "Ezhel Radio", "AYNA"],
      ["RT Arabic", "Poker Night", "Al Jazeera"],
    ];
    let row = 0;
    let col = 0;
    const pressed: string[] = [];
    const execFile = vi.fn<EcosystemExecFile>(async (_file, args) => {
      const cmd = args.slice(2).join(" ");
      const ok = (stdout: string) => ({
        ok: true,
        stdout,
        stderr: "",
        exitCode: 0,
      });
      if (cmd === "get-state") return ok("device\n");
      if (cmd.includes("dumpsys power")) return ok("mWakefulness=Awake\n");
      if (cmd.includes("uiautomator dump")) {
        const xml = grid
          .slice(row)
          .flatMap((r, ri) =>
            r.slice(ri === 0 ? col : 0).map((label, ci) => {
              const x1 = 116 + ci * 432;
              const y1 = 240 + ri * 500;
              return `<node content-desc="${label}" focusable="true" focused="${
                ri === 0 && ci === 0
              }" bounds="[${x1},${y1}][${x1 + 392},${y1 + 318}]" />`;
            })
          )
          .join("");
        return ok(`<hierarchy>${xml}</hierarchy>`);
      }
      if (cmd.startsWith("shell input keyevent")) {
        for (const key of args.slice(5)) {
          pressed.push(key);
          if (key === "KEYCODE_DPAD_DOWN") {
            row = Math.min(row + 1, grid.length - 1);
            col = 0;
          }
          if (key === "KEYCODE_DPAD_RIGHT")
            col = Math.min(col + 1, (grid[row]?.length ?? 1) - 1);
        }
        return ok("");
      }
      return ok("");
    });
    const actions = new HeySovraEcosystemActions({
      execFile,
      sleep: async () => {},
      resolveBinary: (name) => (name === "adb" ? ADB : null),
    });
    const res = await actions.tvControl({
      action: "screen",
      query: "Al Jazeera'ya gir",
    });
    expect(res).toMatchObject({ ok: true, data: { via: "ui" } });
    expect(grid[row]?.[col]).toBe("Al Jazeera");
    expect(pressed).toEqual([
      "KEYCODE_DPAD_DOWN",
      "KEYCODE_DPAD_RIGHT",
      "KEYCODE_DPAD_RIGHT",
      "KEYCODE_DPAD_CENTER",
    ]);
  });
});
