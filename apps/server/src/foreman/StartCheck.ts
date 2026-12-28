import { execFile } from "node:child_process";
import { homedir } from "node:os";

import { limitsProblem } from "./Limits.ts";

/** `EX_TEMPFAIL`, which `gpu` uses too: nothing to do now, look again next time. */
const NOTHING_NEW = 75;
const TIMEOUT_MS = 3 * 60_000;
const SHOWN = 6_000;

const DIRECTIVE = /^Only when: *(.+)\r?\n+/;

/** The command that decides whether a scheduled task starts, from its prompt's first line. */
export function startCheckOf(
  prompt: string,
): { readonly command: string; readonly prompt: string } | null {
  const match = DIRECTIVE.exec(prompt);
  return match && { command: match[1]!.trim(), prompt: prompt.slice(match[0].length) };
}

export type StartCheckResult =
  | { readonly start: true; readonly prompt: string }
  | { readonly start: false; readonly reason: string };

const run = (command: string, timeout: number) =>
  new Promise<{ readonly code: number | null; readonly output: string }>((resolve) => {
    execFile(
      "/bin/bash",
      ["-c", command],
      { cwd: homedir(), timeout, killSignal: "SIGKILL", maxBuffer: 4_000_000 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        const more = code === 0 || code === NOTHING_NEW ? "" : stderr || error?.message;
        resolve({ code, output: `${stdout}\n${more}`.trim() });
      },
    );
  });

/**
 * Runs the check, so a quiet period costs no model turn. What it prints goes to the session. A check
 * that breaks starts the session too: one that stopped silently would look like a quiet one.
 */
export async function runStartCheck(
  check: { readonly command: string; readonly prompt: string },
  options: {
    readonly force?: boolean;
    readonly deadline?: boolean;
    readonly hub?: string;
    readonly timeoutMs?: number;
  } = {},
): Promise<StartCheckResult> {
  const problem = await limitsProblem(options.hub);
  if (problem) return { start: false, reason: problem };
  const { code, output } = await run(check.command, options.timeoutMs ?? TIMEOUT_MS);
  if (code === NOTHING_NEW && options.deadline && !options.force)
    return {
      start: true,
      prompt:
        "The scheduled check is still idle after 24 hours. Report the timeout. The condition was not met. Do not execute the conditional work or schedule another poll.",
    };
  if (code === NOTHING_NEW && !options.force)
    return { start: false, reason: output.slice(-300) || "nothing new" };
  const heading =
    code === 0 || code === NOTHING_NEW
      ? "The start check found:"
      : `The start check \`${check.command}\` failed (${code ?? "stopped or not found"}). Find out why, as part of this run. It printed:`;
  return {
    start: true,
    prompt: output ? `${check.prompt}\n\n${heading}\n${output.slice(-SHOWN)}` : check.prompt,
  };
}
