/** How sessions and the manager write anything that the owner reads on a card. */
export const OWNER_TEXT =
  "Phone card for owner (<=60 plain words): what happened, one question naming the choice + yes/no outcomes, then “I recommend …” + short reason. No IDs, errors, paths, tool names, or unnecessary numbers.";

/** For a question about agreed parts, whose card has two fixed buttons. */
export const YES_ALLOWS =
  "Phrase so Yes allows the change and No keeps the original plan.";

/** The same choice as text, for cards and messages that show only that. */
export const decisionText = (d: {
  readonly question: string;
  readonly recommend: "yes" | "no";
  readonly yesMeans: string;
  readonly noMeans: string;
  readonly reason: string;
}) => {
  const end = (line: string) => line.trim().replace(/[.\s]*$/, ".");
  const question = d.question.trim();
  return `${question}${question.includes("?") ? "" : "?"} Yes: ${end(d.yesMeans)} No: ${end(d.noMeans)} I recommend ${d.recommend}: ${end(d.reason)}`;
};

export const CAPTION_TEXT =
  "One plain sentence naming what the first file shows and what to inspect (e.g. which side is new); otherwise a question's image stays in details.";

const ID = /\b[rtgi]-[0-9a-f]{6,}\b/i;
const PATH = /(?:^|[\s(“"'`])(?:~|\/[\w.-]+)\/[\w.-]+/;

/** What keeps a text to the owner from being readable, or null. */
export function unreadable(text: string): string | null {
  const id = ID.exec(text)?.[0];
  if (id) return `Say what ${id} is in words; the owner doesn't know ids.`;
  if (PATH.test(text)) return "Leave file paths out; the files are on the card.";
  return null;
}
