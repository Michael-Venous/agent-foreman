import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * What the improvement loops may never change, kept here because they can edit the files that say it.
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
- What the owner decided stays decided, including the 90-minute audit and its auditors. The review may recommend a change with evidence.
- Nobody marks their own work: whoever made a fix doesn't decide that it held, and scoring never changes to make a score look better. Date every scoring change.
- Checks for safety, accuracy or product quality aren't removed to save time or tokens.
- It doesn't interrupt working sessions or take a device.`,
  },
  {
    file: "research/manager-audits/README.md",
    heading: "## Set by the owner",
    text: `- An audit every 90 minutes when something was managed (2026-12-24: "audit you every 90 minutes for efficiency and effective management ... keep track of those scores to see if we are improving over time").
- Four independent auditors: three Claude Opus 5.6 and one Gemini Neon (2026-12-24: "add gemini neon to the sub agent review list").
- The scores stay in [scores.csv](scores.csv).`,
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
