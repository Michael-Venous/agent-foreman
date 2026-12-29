/** How sessions and the manager write anything that the owner reads on a card. */
export const OWNER_TEXT =
  "The owner reads it on a phone and doesn't know the work. In at most 60 everyday words: first what happened, then one question that names the choice, what yes and what no lead to, and last “I recommend …” with a short reason. No ids, error messages, file paths, tool names or measurements, unless the choice depends on them.";

/** For a question about agreed parts, whose card has two fixed buttons. */
export const YES_ALLOWS =
  "Ask it so that yes allows the change and no keeps the original plan, because the card's buttons say that.";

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
  "One plain sentence for the owner on what the first picture or clip in files shows and what to look at, such as which side is new. Without it, a question's picture stays in the details.";

const ID = /\b[rtgi]-[0-9a-f]{6,}\b/i;
const PATH = /(?:^|[\s(“"'`])(?:~|\/[\w.-]+)\/[\w.-]+/;

/** What keeps a text to the owner from being readable, or null. */
export function unreadable(text: string): string | null {
  const id = ID.exec(text)?.[0];
  if (id) return `Say what ${id} is in words; the owner doesn't know ids.`;
  if (PATH.test(text)) return "Leave file paths out; the files are on the card.";
  return null;
}
