/**
 * What the owner's own messages do to the board: a pause, a step that waits for them, a go or a
 * decision. A task that stops by mistake costs hours, so anything unclear changes nothing.
 */

export type WordKind = "pause" | "before" | "go" | "decision";
export interface Heard {
  readonly kind: WordKind;
  /** The owner's own sentence. */
  readonly words: string;
}

/** Their own typing, without pictures, links, quoted text and pasted code. */
export const typed = (text: string) =>
  text
    .replace(/```[\s\S]*?(```|$)/g, "\n")
    .replace(/^\s*>.*$/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ");

/** One line per sentence or list point, "1. yes 2. use the old one" included. */
const lines = (text: string) =>
  typed(text)
    .split(/(?<=[.!?]["”’)]*)\s+|\n+|\s+(?=\d{1,2}[.)]\s)/)
    .map((line) => line.replace(/^\s*(\d{1,2}[.)]|[-*•])\s+/, "").trim())
    .filter((line) => /\p{L}/u.test(line));

/** "Ok so please …" and "I want you to …" say nothing by themselves. */
const LEAD =
  /^(?:(?:ok(?:ay)?|yes|yeah|yep|yup|sure|no(?=\s*[,.:;!-])|nah|and|but|so|then|also|actually|just|now|please|pls|plz|perfect|great|good|cool|nice|alright|right|fine|hey|well|honestly|first(?:ly)?|for now|lets|let['’]?s|you (?:can|may|should|could)(?: now)?|(?:can|could|would) you|i(?:['’]d| would)? (?:want|need|like) (?:you|u) to|go ahead and|i (?:say|think) (?:we|you) should|we should|we can)[\s,.:;!-]+)+/i;
/** "When you finish, …" and "if possible …" come before the order itself. */
const CLAUSE =
  /^(?:if possible,?|(?:if|when|once|after|before|in|for|during|on|at|then)\b[^,]{0,80},)\s+/i;
/** "If it takes long, stop" and "once I've checked them, publish" order nothing yet. */
const CONDITION = /^(?:if(?! possible\b)|when|once|after|before|until|till|unless)\b/i;
const bare = (line: string) => line.replace(LEAD, "").replace(CLAUSE, "").replace(LEAD, "");

/** Asks for something to read, and decides nothing. */
const ASKS =
  /^(?!\W*(?:can|could|would|will) you\b)(?:.*\?["”’)]*$|(?:what|how|why|who|which|when|where|is|are|was|were|does|did|has|wdym|any|(?:do|have|can|could|will|would|should) (?:i|we|you|they))\b)/i;
const TELLS =
  /^(?:(?:concisely|briefly|quickly|also|just)\s+)*(?:list|tell|(?:give|send|show|get|find|return|bring) (?:me|us|back)|give (?:command|status)|explain|summari[sz]e|describe|recap|repeat|catch me|remind|report|walk me|elaborate|clarify|confirm|estimate|compare|rate|check (?:if|whether|what|how|on|the status|my)|let me know|lmk|return with|figure out (?:what|why|how|where|if)|find out|look (?:up|into)|search|wdyt|thoughts|status|eta)\b/i;

/** What only the owner can end: "until I say", "for my approval", "while I test". */
const OWNER =
  "(?:(?:until|till|til|while|as|before|unless|for|on)\\s+)?(?:i(?:['’](?:m|ve|ll))?\\b|me\\b|my\\b)";
/** Nothing in particular, so everything. */
const ALL =
  "(?:this|that|it|here|there|now|everything|all|(?:all |the |your |any )*(?:work|working|tasks?|jobs?|session)|(?:for )?(?:now|a (?:bit|sec|second|minute|min|moment|while))|right (?:here|there|now)|the (?:whole|entire) (?:thing|task))";
/** "Until the render is done" ends by itself, so it isn't the owner's pause. */
const SOMEDAY =
  "(?:i\\b|i['’]|me\\b|my\\b|we\\b|later\\b|to(?:morrow|night)\\b|further\\b|(?:the |next |this )?(?:morning|evening|afternoon|week|weekend|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\\b)";
const STOPS = new RegExp(
  `^(?:pause|stop|halt|freeze|hold(?: (?:off|on|up|it|still))?|stand by|standby)(?:\\s+${ALL})*(?:\\s*[,.!;:]*$|\\s*[,;(-]+\\s|\\s+(?:please|pls)\\b|\\s+(?:and|then)\\s+(?!start|continue|run|do\\b)|\\s+(?:so|because|since)\\s|\\s+(?:until|till|til|while|as|before)\\s+${SOMEDAY})`,
  "i",
);
const WAITS = new RegExp(
  `^(?:wait|hold(?: (?:off|on))?|pause)(?:\\s+${ALL})*\\s+(?:until|till|til|for|while|on)\\s+(?:i\\b|i['’]|me\\b|my\\b|(?:the |an? )?(?:go|ok|okay|approval|word) from me)`,
  "i",
);
const NOTHING = new RegExp(
  `^(?:don['’]?t|do not|dont)\\s+(?:continue|proceed|start|go on|do (?:anything|any work)|work)(?:\\s+${ALL})*\\s*(?:[.!,;]|$|yet\\b|(?:until|till|til|before|unless|without)\\s+${OWNER})`,
  "i",
);
const PAUSING =
  /^i(?:['’]m| am| will be|['’]ll be) (?:pausing|stopping|holding|putting) (?:you\b(?! on)|(?:this|your|the) (?:work|task|session|job)\b)/i;
/** Only the owner's own step ends a wait with "before". "Wait before the bake ends" names no owner. */
const STEP =
  "(?:before|prior to)\\s+(?:you\\s+|we\\s+)?(?!i\\b|that\\b|this\\b|then\\b)[\\p{L}\\d]";
const BEFORE = [
  new RegExp(
    `^(?:make sure (?:you|to) )?(?:pause|stop|wait|hold(?: (?:off|on))?|check(?: in)?(?: with me)?|ask(?: me)?|confirm(?: with me)?|run it by me|talk to me|(?:show|tell|send|get|wait for) (?:me|my)|let me (?:see|check|know|look|confirm|approve|decide|verify|test))\\b[^,;:]*\\b${STEP}`,
    "iu",
  ),
  /(?:^|[,;]\s*|\b(?:but|and|so|please)\s+)(?:don['’]?t|dont|do not|no|never)\b(?!\s+(?:need|have|worry|want))[^.!?]*\b(?:until|till|til|unless|before|without)\s+(?:a\s+|you\s+(?:have|get|ask)\s+)?(?:i\b|i['’]|me\b|my\b|asking|approve|approval|(?:the )?(?:ok|okay|go)\b)/i,
  /^(?:(?:don['’]?t|dont|do not)\s+(?!need|have|want|worry)\p{L}+|no\s+(?!need|idea|worries)\p{L}+)(?:\s+(?!until|if)\S+){0,5}\s+yet\b/iu,
  /^before you\b.*\b(?:ask|show|check with|wait for|tell|confirm with)\s+(?:me|my)\b/i,
  /\b(?:after|once|when|until|till)\s+i(?:['’]ve| have)?\s+(?:approved?|ok|okay|confirm(?:ed)?|sign(?:ed)? off|accept(?:ed)?|review(?:ed)?)\b/i,
  // "Everything ready, just waiting for my authorization to post" and "post it on my confirmation".
  /\b(?:waiting (?:for|on)|(?<!\b(?:wait|hold|pause|stop)\s+)(?:on|after|pending)) my (?:authori[sz]ation|approval|confirmation|ok(?:ay)?|go)\b/i,
  /^(?:show|send) me\b[^,;:]*\bfirst\W*$/i,
  // One step waits, the rest goes on.
  /^(?:pause|hold(?: off)?(?: on)?)\s+(?:just\s+)?(?:the\s+)?(?:send(?:ing)?|upload(?:ing)?|releas(?:e|ing)|publish(?:ing)?|post(?:ing)?|launch)\b(?!\s+(?:task|work|notes?|session)\b)/i,
  /^i(?:['’]ll| will| want to| need to| have to| must)?\s+(?:sign off|approve|decide|confirm|review)\b[^,;:]*\b(?:before|first)\b/i,
];

const GOES =
  /^(?:continue|proceed|prcoeed|carry on|resume|go(?: ahead| for it| on)?$|go ahead|go for it|keep (?:going|working|at it)|get (?:going|started|this done|it done)|start(?: now| it| on (?:it|this))?$|approved|do (?:it|that|both|all)|unpause|good to go|(?:you have |u have )?(?:my |full )?(?:permission|go[- ]ahead|approval|ok) to)\b/i;
/** "Release 2.1" is the go for that release, and "4060 first, continue" is a go too. */
const HANDS_OUT =
  /^(?:release|publish|upload|rent|buy|ship)\s+(?!me\b|us\b|notes?\b|(?:the |my |second )*(?:gpus?|cards?|pc|priority|\d{4})\b|(?:is|was|are|has|now|page)\b)\S/i;
const GOES_LATER =
  /(?:[,;:]|\b(?:then|and|so))\s*(?:(?:please|just|you can|now)\s+)*(?:continue|proceed|resume|carry on|go ahead|go for it)(?:\s+(?:now|please|then|with it))?\s*[.!]*$/i;
const PERMITS =
  /\b(?:you (?:may|can|have(?: my| full)* (?:permission|approval|judge?ment|ownership|go[- ]ahead)[^.!?]*\bto|(?:['’]re|are) (?:good|clear|free) to)|(?:full |my )?permission to|i (?:give|gave) you (?:the )?(?:go|ok|permission)|we(?:['’]re| are) good to|feel free to)\s+(?:\w+\s+)?(?:continue|proceed|carry on|go|resume|start|publish|rent|release|send|upload|ship|spend)\b/i;
const DECIDES = new RegExp(
  [
    "\\b(?:i|we)(?:['’]ve| have)? (?:decided|approved?|authori[sz]ed?|agree|chose|choose|pick|confirm|accept|prefer|changed my mind|hate|love|want|need|like|don['’]?t (?:want|like|need)|dont (?:want|like|need)|rather)\\b",
    "\\bi(?:['’]d| would)(?: much)? (?:like|prefer|rather|love)\\b",
    "\\b(?:approved|decided|instead|rather than|from now on|no longer|no need|not needed|unneeded|needed|required|disregard|ignore|only|never|always|must|should(?:n['’]?t)?|has to|have to|needs? to|priority|prioriti[sz]e|deadline|budget|final|good enough|full (?:judge?ment|ownership|permission))\\b",
    "^(?:no|not|don['’]?t|dont|do not)\\b",
    "\\b(?:looks?|sounds?|is|are|its|it['’]s) (?:good|great|perfect|fine|amazing|better|worse|bad|off|wrong|too|not)\\b",
    "\\btoo \\p{L}+\\b",
    "\\bnot (?:rn|now|yet|today)\\b",
    "^i meant?\\b",
  ].join("|"),
  "iu",
);
/** A plain order: it starts with a verb, as nearly every wish of the owner does. */
const ORDERS =
  /^(?:(?:quickly|fully|cleanly|carefully|efficiently|once \w+ \w+,?|when \w+ \w+,?|if \w+ \w+,?)\s+)?(?:make|use|change|replace|swap|switch|drop|remove|delete|add|keep|leave|set|put|move|take|turn|try|get|fix|improve|increase|decrease|reduce|raise|lower|render|bake|build|create|write|rewrite|redo|revise|redesign|revamp|update|upgrade|upload|publish|post|release|ship|send|rent|buy|run|test|verify|implement|integrate|install|uninstall|clean|cleanup|clear|organi[sz]e|optimi[sz]e|refactor|review|finish|complete|start|begin|have|spawn|give|work|note|save|store|rename|merge|split|combine|include|exclude|skip|avoid|allow|stop|cancel|kill|limit|cap|pin|target|focus|aim|match|follow|copy|convert|export|import|design|draft|prepare|polish|refine|adjust|tweak|tone|speed|slow|extend|shorten|crop|show|hide|disable|enable|restore|revert|undo|pull|push|deploy|animate|simulate|model|generate|record|cut|mix|sync|do|ensure|coordinate|delegate|let|treat|stick|go with|apply|choose|pick|animated|apologize|wait|pause|check|look|find|search|research|investigate|profile|compare|download|log|sign|transfer|migrate|port|scale|bring|double|half|hold|perform|submit|remember|be|see|play|playtest|free|reply|answer|consider|continue|proceed|pause|attach|link|mention|say|state|cite|open|close|connect|retry|repeat|recreate|rework|rethink|rebuild|reset|restart)\b/i;
/** "Stop it. Leave it ready to restart" is still a pause. */
const LEAVES =
  /^(?:leave|keep|save|store|note|free|release (?:the |your )?(?:gpu|card|pc|device|priority)|close|be ready|make sure (?:it|that|you)(?:['’]s| is| can)?\b.*\b(?:resum|restart|saved|ready|free))/i;
/** What happened, not what is wanted. */
const NEWS =
  /^(?:pc|the pc|we|it|this|that|they|power|fyi|just fyi|i(?:['’]m| am| was| have| had| just| got| did))\b/i;

/** "Stop, the third shot is too dark" is about the work. "Stop, I need the PC" is about the owner. */
const REMARK =
  /^(?:stop|halt|wait|hold(?: (?:on|off|up))?)\b[^,;(]{0,30}[,;(](?!\s*(?:i(?:['’](?:m|ll|ve)| am| will| have| need| want to| must| gotta)\b|let me\b|we\b|my\b|until\b|till?\b|for\b|(?:wait|hold|pause|leave|stand by)\b|don['’]?t\b|do not\b|please\b|pls\b|(?:the |my |this )?(?:pc|computer|machine|power|system|internet)\b))/i;
/** What the PC or the power does isn't work for the session. */
const MACHINE = /^(?:the |my |this )?(?:pc|computer|machine|power|system|internet)\b/i;

/** "Pause the drift film as I check it" is a pause of the task only where that is the task. */
const STOPS_NAMED = new RegExp(
  `^(?:pause|stop|halt|hold(?: off)?(?: on)?)\\s+(?:work(?:ing)? on\\s+)?(?!on\\b|using\\b|doing\\b)([^,.;:!]+?)(?:\\s+(?:so|because|since|for now|for a|please)\\b.*|\\s+(?:until|till|til|while|as)\\s+${SOMEDAY}.*|[,.;:!].*)?$`,
  "i",
);
/** "Hold on, use the red palette instead" corrects the work and goes on. */
const orders = (said: string) =>
  said
    .split(/[,;:]\s+|\s+(?:and|then|but)\s+/)
    .slice(1)
    .map(bare)
    .some(
      (part) =>
        // "Pause, these need fixing before the release" is work too.
        (ORDERS.test(part) || /(?<!\bi )\b(?:needs?|must|has to|have to|should)\b/i.test(part)) &&
        !LEAVES.test(part) &&
        !MACHINE.test(part) &&
        !TELLS.test(part) &&
        !/^(?:let me|wait|hold|pause|stop|check with|ask|show me)\b/i.test(part),
    );

const REFUSES = /(?:\b(?:no|not|never|dont|cant|cannot)|n['’]t)\b/i;
/** "You can publish it" is a go, "you can not publish it" is none. */
const permits = (line: string, rule: RegExp) => {
  const found = rule.exec(line);
  return found !== null && !REFUSES.test(line.slice(0, found.index + found[0].length));
};

const AGREES =
  /^(?:(?:yes|yeah|yep|yup|sure|ok(?:ay)?|approved|absolutely|perfect|great|good|cool|nice|fine|agreed|please|now|then|(?:that|it|this)(?:['’]?s| is)? (?:good|great|fine|ok(?:ay)?|works)|(?:sounds|looks) (?:good|great|fine)|works|you (?:can|may)|i (?:agree|approve)(?: (?:it|that|this))?|go(?: ahead| for it)?|do (?:it|that)|with (?:it|that)|for me)(?:[\s,.!:;-]+|$))+$/i;
/** Only a yes, or a yes and a go, with nothing else in it. */
export const bareYes = (text: string) =>
  AGREES.test(text.trim()) &&
  /\b(?:yes|yeah|yep|yup|sure|ok(?:ay)?|approved?|absolutely|go|do (?:it|that)|sounds good|works|agreed?|fine|you (?:can|may))\b/i.test(
    text,
  );
/** "Ok" is a yes to a question, but it doesn't end a pause. */
export const onlyAgrees = (text: string) =>
  bareYes(text) && !/\b(?:go|do (?:it|that)|approved?)\b/i.test(text);

const GO_ON = "(?:continue|proceed|resume|carry on|go (?:on|ahead)|keep (?:going|working)|unpause)";
const RESUMES = new RegExp(
  `^(?:(?:do it|go(?: for it)?|good to go|approved|start(?: now| again| it)?)\\W*$|${GO_ON}(?:\\s+(?:now|then|please|it|this|that|again|here))*(?:\\W*$|\\s*[,;:]\\s|\\s+(?:with|without|on|from|as|where|and|but|until|till?|while|your|the work|work|working|\\p{L}+ing)\\b))`,
  "iu",
);
const LETS = new RegExp(`^(?:have|let) (?:\\S+ ){1,6}?${GO_ON}(?: now| please| again)?\\W*$`, "i");
// A model switch alone does not end a pause. Keep the target separate from the
// model so a shared model name cannot resume a different task.
const SWITCH_AND_GO =
  /^switch (.{1,80}?) to ([\w. -]{1,80}) and let it (?:continue|resume|proceed|carry on)[.!]*$/i;
const FREES = new RegExp(
  `(?:permission|judge?ment|clear|free|good|you (?:can|may)) .*?\\b(?:to )?${GO_ON}\\b`,
  "i",
);
/**
 * Whether a go is about the work itself, so that it ends a pause. "Upload the stills here" and
 * "resume the old intro music" don't. `named` says that it names the task.
 */
export const resumes = (line: string, named = false) => {
  if (/\bpaus(?:e|ing)\b|\bpaused (?:until|till?)\b/i.test(line) || REFUSES.test(line))
    return false;
  const said = bare(line);
  return (
    [RESUMES, LETS, FREES].some((rule) => rule.test(said) || rule.test(line)) ||
    (named && SWITCH_AND_GO.test(said)) ||
    GOES_LATER.test(line) ||
    (named && new RegExp(`^${GO_ON}\\b`, "i").test(said))
  );
};

/** What one message of the owner says, in the order they said it. `isTask` knows its task by name. */
export function hear(
  text: string,
  isTask: (name: string) => boolean = () => false,
): readonly Heard[] {
  const found: Heard[] = [];
  let answered = false;
  for (const line of lines(text)) {
    const said = bare(line);
    // "Could you keep it darker?" asks for it. "Do it, ok?" and "is it done?" are questions.
    if (ASKS.test(line) || (!/^\W*(?:can|could|would|will) you\b/i.test(line) && ASKS.test(said)))
      continue;
    const later = CONDITION.test(line.replace(LEAD, ""));
    const add = (kind: WordKind) => found.push({ kind, words: line });
    const named = STOPS_NAMED.exec(said)?.[1];
    const stops =
      NOTHING.test(said) ||
      (named && isTask(named)) ||
      STOPS.test(said) ||
      WAITS.test(said) ||
      PAUSING.test(said);
    const waits = BEFORE.some((rule) => rule.test(said) || rule.test(line));
    if (stops && (NOTHING.test(said) || !waits)) {
      // Later, or together with other work, it is something for the session to follow.
      add(later || orders(said) || REMARK.test(said) ? "decision" : "pause");
      continue;
    }
    if (waits) {
      // "Continue once I approve" waits too.
      const own = /\b(?:after|once|when|until|till?)\s+i\b/i.test(line);
      if (!later && !own && (GOES.test(said) || permits(line, PERMITS))) add("go");
      add("before");
      continue;
    }
    const switching = SWITCH_AND_GO.exec(said);
    const goes =
      !later &&
      (GOES.test(said) ||
        HANDS_OUT.test(said) ||
        (switching && !REFUSES.test(line) && isTask(switching[1]!)) ||
        /^(?:have|let) (?:\S+ ){1,6}?(?:continue|proceed|resume|carry on|go (?:on|ahead))\b/i.test(
          line.replace(/^(?:ok(?:ay)?|yes|now|please)[\s,]+/i, ""),
        ) ||
        permits(line, /\bgive\b[^.!?]*\bthe (?:go[- ]?ahead|go|ok|green light)\b/i) ||
        permits(line, GOES_LATER) ||
        permits(line, PERMITS) ||
        (!answered && bareYes(line)));
    answered = true;
    if (goes) add("go");
    if (TELLS.test(said)) continue;
    // "Continue" alone decides nothing; "continue without vectors" does.
    if (goes && !/\b(?:with|without|but|using)\s/i.test(said)) {
      if (said.split(/\s+/).length < 4 || /^\p{L}+(?: \p{L}+)? if\b/iu.test(said)) continue;
    }
    if (DECIDES.test(line) || ORDERS.test(said) || (goes && !NEWS.test(said))) add("decision");
  }
  // "Stop it. Do 4k instead" stops one thing. Only a message that leaves nothing else to do now is
  // a pause of the task.
  const stop = found.findIndex((h) => h.kind === "pause");
  // One "stop" among a page of notes is about something in them.
  const more =
    (found.length > 4 && !(stop === 0 && /^\p{L}+(?: on)?\W*$/u.test(bare(found[0]!.words)))) ||
    found.some((h, i) => {
      const said = bare(h.words);
      return (
        h.kind === "go" ||
        (i > stop && h.kind === "decision" && ORDERS.test(said) && !LEAVES.test(said))
      );
    });
  return more
    ? found.map((h) => (h.kind === "pause" ? { ...h, kind: "decision" as const } : h))
    : found;
}
