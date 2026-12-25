import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * What the weekly look may never change, kept here because it can edit the file that says it.
 * Only the owner changes these. Change the file and this copy in one commit, quoting them.
 */
export const LIMITS: ReadonlyArray<{
  readonly file: string;
  readonly heading: string;
  readonly text: string;
}> = [
  {
    file: "research/improvement/README.md",
    heading: "## Limits",
    text: `Only the owner changes these.

- The system can't widen its own permissions. Publishing, spending, prices, contacting people and restricted places keep their rules.
- What the owner decided stays decided. A review may recommend a change with evidence.
- Agreed on 2026-12-24, first "go ahead with the plan", then that evening "use your judgment based on both your recommendations and Astros whatever you think is best. then proceed with the updated recommendation": one independent Claude Opus 5.6 reviewer looks at costly work before it starts and at work that stalls, and only advises. A short weekly look rechecks past fixes, counts avoidable step-ins and names what can be removed. They replace the 90-minute audits and the daily review. The measures are avoidable step-ins a day and results accepted the first time. The audit scores stay as history.
- A lesson becomes a shared rule only after two separate cases, when code can't hold it, and when a test it wasn't written from fails without it. A rule that stays quiet for 14 days gets a look, never automatic removal: quiet can also mean it works.
- Nobody marks their own work: whoever made a fix doesn't decide that it held, and scoring never changes to make a score look better. Date every scoring change.
- Checks for safety, accuracy or product quality aren't removed to save time or tokens.
- It doesn't interrupt working sessions or take a device.`,
  },
];

const words = (text: string) => text.replace(/\s+/g, " ").trim();

/** The text under a heading, up to the next one of the same level. */
export function sectionOf(markdown: string, heading: string): string | null {
  const [, after] = `\n${markdown}`.split(`\n${heading}\n`);
  return after === undefined ? null : after.split(/\n## /)[0]!;
}

/** Where the last problem told to the manager is kept. */
export const LIMITS_KEY = "limits-problem";

/** Names what differs from the owner's limits, or null when all of them stand as written. */
export async function limitsProblem(
  hub = process.env.FOREMAN_HUB ?? join(homedir(), "Assistant"),
): Promise<string | null> {
  for (const { file, heading, text } of LIMITS) {
    const markdown = await readFile(join(hub, file), "utf8").catch(() => "");
    if (words(sectionOf(markdown, heading) ?? "") !== words(text))
      return `“${heading.slice(3)}” in ~/Assistant/${file} no longer says what the owner set`;
  }
  return null;
}
