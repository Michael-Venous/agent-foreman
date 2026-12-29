// @effect-diagnostics globalDate:off - a plain clock that the test moves.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { allowed } from "./GoalAgreed.ts";
import { applyReport, approveGoal } from "./GoalEngine.ts";
import { askedOwner, listedYes } from "./GoalOwner.ts";
import type { Said } from "./GoalReview.ts";
import { GoalStore } from "./GoalStore.ts";

/** One reply to a list of open questions, as on the evening of 28 December. */

const MINUTE = 60_000;
let store: GoalStore;
let now: number;
let said: Said[];

const ask = (goalTitle: string, title: string, text: string, parts: readonly string[] | null) => {
  now += MINUTE;
  const goal =
    store.listGoals().find((g) => g.title === goalTitle) ??
    store.createGoal({ title: goalTitle, result: "It is live" });
  if (goal.status === "draft") approveGoal(store, store.getGoal(goal.id)!, "go", "manager");
  const task = store.createTask(goal.id, { title, brief: title, threadId: `s-${title}` });
  return store.addItem({
    ...{ goalId: goal.id, taskId: task.id, kind: "question", text, parts },
  }).id;
};
const list = (text: string) => {
  now += MINUTE;
  return { at: new Date(now).toISOString(), text };
};
const reply = (text: string, before?: { at: string; text: string }, thread = "manager") => {
  now += MINUTE;
  said.push({
    ...{ id: `m-${said.length}`, thread, where: thread, at: new Date(now).toISOString(), text },
    ...(before ? { before } : {}),
  });
};
const yes = (id: string, quote = said.at(-1)!.text) =>
  listedYes(said, `The owner said: "${quote}"`, store.getItem(id)!, askedOwner(store));

const cards = () => ({
  fumaris: ask(
    "Fumaris • eliminate volumetric grid artifacts",
    "Fumaris • complete grid repair",
    "Fumaris removes the star ribs and passes all 426 tests. Two limits remain: two shots lose 1–3% detail, and mixed scenes keep ribs. Allow these limits for release tests, or require a wider fix? Recommend yes.",
    [
      "Fine detail intact",
      "Grid gone in all affected smoke",
      "Full release suite on all affected devices",
    ],
  ),
  aquaris: ask(
    "Aquaris • release checks",
    "Aquaris • settle Fast Surface Tension stream cause",
    "The new solver matches the shipping version's speed. Its droplet stream keeps about 16% less liquid. May the new solver keep the smaller stream? Yes accepts it. No means I keep working on it. I recommend yes, because matching would copy an error.",
    ["Droplet streams keep at least as much liquid as the shipping version"],
  ),
  mac: ask(
    "RainFlow • release checks",
    "RainFlow • Apple Silicon verification",
    "On the Mac, RainFlow 2.0 plays faster than 1.0, but misses three limits. Release with these? Yes accepts all three. No means more fixes and retesting. I recommend yes: normal playback is better.",
    [
      "No slowdown over 2%: one-sample Cycles renders on the Mac",
      "Matching water coverage: trail length on the Mac",
    ],
  ),
});
const managerList = (c: ReturnType<typeof cards>) =>
  list(`**Three board cards in \`☑\` (top bar) need your tap right now** — I recommend **Yes** on all:

1. **Fumaris (\`${c.fumaris}\`) — Recommend Yes** *(testing only, not publishing)*
   - Star ribs removed, 426/426 tests. Allows \`1–3%\` detail loss on two shots so five-card release checks can run.
   - *Needed:* Allow these limits for the remaining five-card release tests?

2. **Aquaris (\`${c.aquaris}\`) — Recommend Yes** *(testing only)*
   - Matches shipping speed (\`0.995×\`). Allows keeping the \`~16%\` smaller droplet stream.
3. **RainFlow Mac (\`${c.mac}\`) — Recommend Yes**
   - Passes \`58/58\` checks. Allows all three Mac misses.

**Later / no rush:**
- **Terraris showcase reel:** pick opening A vs B and clear music before publishing.`);
const CHECK = `**Yes, it's running smoothly now.** Three things need you:

1. **Windows laptop:** it's still offline, which is holding up RainFlow's Windows tests. Please switch it on.
2. **Fumaris card:** allow the grid fix with its two small limits? The Manager recommends yes. Most of the remaining Fumaris release checks wait on this.
3. **Aquaris card:** the new solver now matches the shipping version's speed, but its droplet stream holds about 16% less liquid. The session recommends accepting that, because much of the old version's extra liquid came from an error.

**Finished**
- **Swarm sweep:** all 24 code changes passed.

If you want the map cleanup, just say **go**.`;

beforeEach(() => {
  store = new GoalStore(":memory:");
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  said = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
});

describe("numbers in a list", () => {
  const under = (c: ReturnType<typeof cards>, second = 2) => `### 1. Release tests

1. **Fumaris (\`${c.fumaris}\`)** allow the two limits for release tests? I recommend yes.
${second}. **Aquaris (\`${c.aquaris}\`)** allow a smaller stream than the shipping version? I recommend yes.`;

  it("doesn't take a numbered heading above the cards for one of them", () => {
    const c = cards();
    reply("1. yes\n2. yes", list(under(c)));
    expect(yes(c.fumaris)?.parts).toHaveLength(3);
    expect(yes(c.aquaris)?.parts).toHaveLength(1);
  });

  it("still settles nothing when two cards have the same number", () => {
    const c = cards();
    reply("1. yes", list(under(c, 1)));
    expect(yes(c.fumaris)).toBeNull();
    expect(yes(c.aquaris)).toBeNull();
  });
});

describe("a reply to the list right above it", () => {
  it.each([
    "proceed with recommendations",
    "proceed with recommendation on all",
    "Ok, go with your recommendations please.",
    "approve all",
    "yes to all recommended",
    "1. yes\n2. allow\n3. approved",
  ])("“%s” settles every listed card", (words) => {
    const c = cards();
    reply(words, managerList(c));
    for (const id of Object.values(c)) {
      const decided = yes(id);
      expect(decided?.parts).toEqual(store.getItem(id)!.parts);
      expect(decided?.words).toMatch(/^Yes to all of it: “/);
    }
    // The release question lets the misses pass and releases nothing.
    expect(yes(c.mac)!.words).toContain("Publishing still waits for its own yes.");
    expect(yes(c.aquaris)!.words).not.toContain("Publishing");
  });

  it("takes “2. allow” under a list that calls the cards by name", () => {
    const c = cards();
    reply("1. not home for laptop\n2. allow\n3. allow", list(CHECK), "check");
    expect(yes(c.fumaris)?.words).toContain("“allow”");
    expect(yes(c.aquaris)?.parts).toHaveLength(1);
    expect(yes(c.mac)).toBeNull();
  });

  it("is recorded so that the finished work passes with it", () => {
    const c = cards();
    reply("proceed with recommendation on all", managerList(c));
    const { goalId, taskId } = store.getItem(c.fumaris)!;
    const text = `The owner said "proceed with recommendation on all"`;
    const { threadId } = store.getTask(taskId!)!;
    applyReport(store, threadId!, { state: "answered", text, about: c.fumaris }, now, said);
    expect(store.getItem(c.fumaris)!.status).toBe("closed");
    for (const part of ["Fine detail intact", "Full release suite on all affected devices"])
      expect(allowed(store, goalId, part)).toContain("Yes to all of it");
  });
});

describe("what a reply to a list never settles", () => {
  it.each([
    ...["ok", "yes", "sure", "proceed", "allow", "go", "sounds good"],
    "proceed with recommendations except Fumaris",
    "proceed with recommendations once the laptop is back",
    "should I approve all?",
    "don't approve all",
    "yes make t3 dev allow. we are being too strict",
    "1. allow\nand look at the reel",
    "1. not yet\n2. later\n3. no",
    "1. allow if it passes",
    "4. allow",
    "1. allow\n1. no",
  ])("“%s”", (words) => {
    const c = cards();
    reply(words, managerList(c));
    for (const id of Object.values(c)) expect(yes(id)).toBeNull();
  });

  it("a card that was not in the list, or was asked after it", () => {
    const c = cards();
    const above = managerList(c);
    const late = ask("Clouds", "Clouds • rebake", "Drop the haze? Recommend yes.", ["Haze"]);
    reply("proceed with recommendation on all", above);
    expect(yes(late)).toBeNull();
    const text = `1. **Clouds (\`${late}\`) — Recommend Yes**`;
    reply("approve all", { ...above, text });
    expect(yes(late)).toBeNull();
    expect(yes(c.fumaris, "proceed with recommendation on all")).not.toBeNull();
  });

  it("anything without the list right above it, or words the owner didn't write", () => {
    const c = cards();
    const above = managerList(c);
    reply("approve all");
    expect(yes(c.fumaris)).toBeNull();
    reply("approve all", { ...above, at: new Date(now + 5 * MINUTE).toISOString() });
    expect(yes(c.fumaris)).toBeNull();
    reply("proceed with recommendations", above);
    expect(yes(c.fumaris, "go with everything you listed")).toBeNull();
  });

  it.each([
    ["no recommendation", "Allow the detail loss?"],
    ["a no", "Recommend No"],
    ["a condition", "recommend Yes if the grid fix was the only reason"],
    ["the opposite", "I don't recommend yes here"],
    ["two views", "The session recommends yes, the manager recommends keeping the plan"],
    ["a yes to the plan itself", "Keep the fine detail as agreed? Recommend yes"],
  ])("a card listed with %s", (_, words) => {
    const c = cards();
    reply("proceed with recommendations", list(`1. Fumaris (${c.fumaris}): ${words}`));
    expect(yes(c.fumaris)).toBeNull();
    reply("1. allow", list(`1. Fumaris (${c.fumaris}): ${words}`));
    expect(yes(c.fumaris)).toBeNull();
  });

  it("publishing, spending or writing to someone that the list doesn't name", () => {
    const post = ask("Reel", "Post it", "Post the reel early? Recommend yes.", [
      "Publish only on Friday",
    ]);
    const buy = ask("Bake", "Rent", "Rent the $40 box? Recommend yes.", ["Local bakes"]);
    const mail = ask("Press", "Mail", "Email the reviewers now? Recommend yes.", ["Quiet start"]);
    const all = [post, buy, mail];
    reply("approve all", list(all.map((id) => `- Card ${id}: Recommend yes`).join("\n")));
    for (const id of all) expect(yes(id)).toBeNull();
    reply(
      "approve all",
      list(
        `- Reel ${post}: publish it today. Recommend yes\n- Bake ${buy}: rent the $40 box. Recommend yes\n- Press ${mail}: email the reviewers. Recommend yes`,
      ),
    );
    for (const id of all) expect(yes(id)).not.toBeNull();
  });

  it("a name that fits two cards, also after one of them is settled", () => {
    const c = cards();
    const other = ask(
      "Fumaris • eliminate volumetric grid artifacts",
      "Fumaris • nebula",
      "Leave the nebula as it is? Recommend yes.",
      ["Nebula rebake"],
    );
    reply("1. no laptop\n2. allow\n3. allow", list(CHECK), "check");
    expect(yes(c.fumaris)).toBeNull();
    expect(yes(other)).toBeNull();
    const { goalId } = store.getItem(c.fumaris)!;
    store.addAgreed({ goalId, words: "Fumaris: allow it", parts: ["Fine detail intact"] });
    store.closeItem(c.fumaris, "Fumaris: allow it");
    expect(yes(other)).toBeNull();
  });

  it("two lists with the same number, and “both” for three", () => {
    const c = cards();
    const point = `1. Fumaris (${c.fumaris}): Recommend yes, for the release checks`;
    reply("1. allow", list(`${point}\n\nLater:\n1. The reel`));
    expect(yes(c.fumaris)).toBeNull();
    reply("approve both", managerList(c));
    expect(yes(c.fumaris)).toBeNull();
  });

  it("what the owner takes back or answers again afterwards", () => {
    const c = cards();
    const above = managerList(c);
    reply("proceed with recommendations", above);
    reply("wait, not yet");
    expect(() => yes(c.fumaris, "proceed with recommendations")).toThrow("wrote again");
    reply("1. no\n2. allow", above);
    expect(yes(c.fumaris, "proceed with recommendations")).toBeNull();
    expect(yes(c.fumaris)).toBeNull();
    expect(yes(c.aquaris)).not.toBeNull();
  });
});
