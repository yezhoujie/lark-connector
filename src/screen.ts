// Reads the text of a terminal pane (what a coding-agent CLI has on screen)
// and works out whether it is stopped on a prompt with options, what kind of
// prompt that is, and which options it offers. Pure: text in, result out.

/** The coding-agent CLIs whose prompts can be recognised. */
export type ScreenCli = 'claude' | 'kimi' | 'agy';

export interface ScreenOption {
  /** The number that picks this option: the one printed on screen, or, when
   *  the screen prints none, its position from the top (1-based). */
  n: number;
  /** The option text without the number and the cursor marker. */
  label: string;
  /** True for the option the cursor sits on right now. */
  cursor: boolean;
}

export interface ParsedScreen {
  /** `question`: the agent is asking the user something (single / multi
   *  select, submit page). `choice`: any other prompt whose options were
   *  recognised (permission approval, trust check). `unknown`: no options
   *  could be found; every other field is then empty. */
  kind: 'question' | 'choice' | 'unknown';
  /** The prompt as printed, from its top to its bottom hint line, without
   *  separator rules and without leading or trailing blank lines. */
  block: string[];
  /** The options, top to bottom. */
  options: ScreenOption[];
  /** Whether the screen itself prints a number in front of each option.
   *  When false, `n` was counted here and number keys will not work. */
  numbered: boolean;
  /** The block with cursor markers dropped and whitespace collapsed. Moving
   *  the cursor does not change it, nor does the time left on Claude Code's
   *  auto-deny countdown or where a narrow pane folds that notice; any other
   *  change to the prompt text does. */
  fingerprint: string;
}

const RULE = /^\s*─{20,}\s*$/;

/** How one CLI draws its prompts: the option lines, the cursor, the hint row under them. */
interface Dialect {
  /** An option line with its number (`1.` or `[1]`), the cursor marker optional in front. */
  numbered: RegExp;
  /** An unnumbered option line with the cursor on it. */
  cursorOnly: RegExp;
  /** The cursor marker at the start of a line, with the space after it. */
  cursorMark: RegExp;
  /** The hint row under the options. */
  footer: RegExp;
}

const CLAUDE_KIMI: Dialect = {
  numbered: /^\s*(?<cur>[❯▶→])?\s*(?:(?<n>\d+)\.|\[(?<m>\d+)\])\s+(?<label>.+?)\s*$/,
  cursorOnly: /^\s*❯\s+\S/,
  cursorMark: /^\s*[❯▶→]\s*/,
  footer: /esc to cancel|esc cancel|↵ confirm|enter to confirm|enter to select/i,
};

// Antigravity CLI marks the cursor with `>` and puts a `↑/↓ Navigate · …` hint
// row under every dialog. Its dialogs title themselves on the line above their
// rule (`Command`, `Create file`, `Question`), and the start-up trust check
// fills the screen with no rule at all.
const AGY: Dialect = {
  numbered: /^\s*(?<cur>>)?\s*(?:(?<n>\d+)\.|\[(?<m>\d+)\])\s+(?<label>.+?)\s*$/,
  cursorOnly: /^\s*>\s+\S/,
  cursorMark: /^\s*>\s*/,
  footer: /^\s*↑\/↓ Navigate\b/,
};
/** The hint row of Antigravity CLI's question form, matched on that row alone. */
const AGY_SKIP = /\besc Skip\b/;

const DIALECTS: Record<ScreenCli, Dialect> = { claude: CLAUDE_KIMI, kimi: CLAUDE_KIMI, agy: AGY };

// Claude Code's notice that an unattended prompt will be refused, redrawn every
// second (`in 1:22`; `in about 2 minutes` for screen readers). Its wording has
// changed between releases: `deny this request in 1:22, to avoid blocking
// progress on an unattended session` up to 2.1.312, `block this request in
// 1:22, to avoid holding up an unattended session` from 2.1.316. Only its frame
// is relied on: a warning sign starting a line (so a command quoting the words
// is left alone), `Claude Code will automatically`, one word, `this request
// in`, and the time; the words after the time are free. A narrow pane folds the
// notice over several lines, at a place that moves as the time gets shorter,
// and Claude Code leaves a blank line under it, so it is read from its first
// line down to the next blank line.
const AUTO_DENY_START = /^[⚠‼]\uFE0F? /;
const AUTO_DENY =
  /^(?<frame>[⚠‼]\uFE0F? Claude Code will automatically \S+ this request in )(?:\d+:\d{2}|about \d+ (?:minute|second)s?)(?![\d:])/;

/** `lines`, each with its whitespace collapsed and trimmed, with Claude Code's
 *  auto-deny notice joined into one line and its time left out. */
function settleCountdown(lines: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (!AUTO_DENY_START.test(line)) {
      out.push(line);
      continue;
    }
    let end = i + 1;
    while (end < lines.length && lines[end] !== '') end++;
    const notice = lines.slice(i, end).join(' ');
    if (!AUTO_DENY.test(notice)) {
      out.push(line);
      continue;
    }
    out.push(notice.replace(AUTO_DENY, '$<frame><left>'));
    i = end - 1;
  }
  return out;
}

const indentOf = (l: string): number => l.length - l.trimStart().length;

const unknown = (): ParsedScreen => ({ kind: 'unknown', block: [], options: [], numbered: false, fingerprint: '' });

/** Finds the prompt at the bottom of `text` and describes it. */
export function parseScreen(text: string, cli: ScreenCli): ParsedScreen {
  const lines = text.split('\n').map((l) => l.trimEnd());
  const { numbered: NUMBERED, cursorOnly: CURSOR_ONLY, cursorMark: CURSOR_MARK, footer: FOOTER } = DIALECTS[cli];

  // The last option line anchors everything else.
  let anchor = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] as string;
    if (NUMBERED.test(l) || CURSOR_ONLY.test(l)) {
      anchor = i;
      break;
    }
  }
  if (anchor < 0) return unknown();
  const numbered = NUMBERED.test(lines[anchor] as string);

  // Unnumbered options: the cursor line plus its neighbours indented like
  // the rest of the list (the cursor marker takes two columns).
  let group: [number, number] = [anchor, anchor];
  if (!numbered) {
    const ind = indentOf(lines[anchor] as string) + 2;
    let j = anchor;
    while (j > 0 && (lines[j - 1] as string).trim() !== '' && indentOf(lines[j - 1] as string) === ind) j--;
    let k = anchor;
    while (
      k + 1 < lines.length &&
      (lines[k + 1] as string).trim() !== '' &&
      indentOf(lines[k + 1] as string) === ind &&
      !FOOTER.test(lines[k + 1] as string)
    ) {
      k++;
    }
    group = [j, k];
  }

  // Bottom: a hint line within three lines below the options, if any.
  let end = group[1];
  let footer = false;
  for (let i = group[1] + 1; i <= Math.min(group[1] + 3, lines.length - 1); i++) {
    if (FOOTER.test(lines[i] as string)) {
      end = i;
      footer = true;
      break;
    }
  }

  // Top: the nearest rule above. A rule sitting right above an option line
  // (the row that follows a rule in Claude's question forms) belongs inside
  // the prompt, so take the one above it; if there is none, the view is clipped.
  const rules: number[] = [];
  for (let i = 0; i < group[0]; i++) if (RULE.test(lines[i] as string)) rules.push(i);
  let r = rules.length - 1;
  const firstBelow = (at: number): string =>
    (lines.slice(at + 1, end + 1).find((l) => l.trim() !== '' && !RULE.test(l)) as string | undefined) ?? '';
  while (r >= 0) {
    const below = firstBelow(rules[r] as number);
    if (!NUMBERED.test(below) && !CURSOR_ONLY.test(below)) break;
    r--;
  }
  // No usable rule: none at all, or every rule has an option line right under
  // it, so the top of the prompt has scrolled off (a long command pushes it
  // out, and a blocked pane cannot be read beyond what is visible). A
  // numbered list with a hint line below it is still a prompt: it is taken
  // to start at the first line on screen, provided its numbers run from 1
  // (checked with the options below). Anything else is a clipped view.
  const clipped = r < 0;
  const firstLine = lines.findIndex((l) => l.trim() !== '');
  // Antigravity CLI's trust check fills the screen and has no rule: an
  // unnumbered list with its hint row under it is the whole prompt, provided
  // there is no rule anywhere on screen and something is shown above the
  // options. Options at the very top of the screen are a clipped view, as for
  // any other CLI; so is a screen whose rules were all passed over above.
  const wholeScreen = cli === 'agy' && rules.length === 0 && !numbered && footer && group[0] > firstLine;
  if (clipped && !(numbered && footer) && !wholeScreen) return unknown();
  // Antigravity CLI titles a dialog on the line right above its rule; the
  // block starts there, and the rule itself is dropped below like any other.
  // Every agy dialog seen has its title there; an untitled one would bring
  // that line of the conversation above it onto the card instead.
  const ruleAt = clipped ? -1 : (rules[r] as number);
  const title = ruleAt > 0 ? (lines[ruleAt - 1] as string) : '';
  const titled = cli === 'agy' && title.trim() !== '' && !RULE.test(title);
  const start = clipped ? firstLine - 1 : titled ? ruleAt - 2 : ruleAt;

  const block = lines.slice(start + 1, end + 1).filter((l) => !RULE.test(l));
  while (block.length > 0 && (block[0] as string).trim() === '') block.shift();
  while (block.length > 0 && (block[block.length - 1] as string).trim() === '') block.pop();
  if (block.length === 0) return unknown();

  const options: ScreenOption[] = [];
  if (numbered) {
    // Walk up from the last option through consecutive numbers, so numbered
    // lines in content shown above the options are left out.
    let want = 0;
    for (let i = anchor; i > start; i--) {
      const m = NUMBERED.exec(lines[i] as string);
      if (!m?.groups) continue;
      const n = Number(m.groups.n ?? m.groups.m);
      if (options.length > 0 && n !== want) break;
      options.unshift({ n, label: m.groups.label as string, cursor: Boolean(m.groups.cur) });
      want = n - 1;
      if (n <= 1) break;
    }
  } else {
    for (let i = group[0]; i <= group[1]; i++) {
      options.push({
        n: i - group[0] + 1,
        label: (lines[i] as string).replace(CURSOR_MARK, '').trim(),
        cursor: i === anchor,
      });
    }
  }

  // Real prompts always offer at least two options; a lone one is a misread
  // (an echoed `❯ message` line, an idle input box).
  if (options.length < 2) return unknown();
  // Without a rule to mark its top, only a list numbered from 1 is trusted to be the whole list.
  if (clipped && options[0]?.n !== 1) return unknown();

  // Matched whole, never as a substring, or on the hint row alone: a
  // permission prompt's command may quote these very words (a grep for them,
  // say) and is still a permission.
  const isQuestion =
    cli === 'claude'
      ? options.some((o) => o.label.trim() === 'Chat about this') || block.some((l) => l.trim() === 'Ready to submit your answers?')
      : cli === 'kimi'
        ? (block[0] as string).trim() === 'question'
        : footer && AGY_SKIP.test(lines[end] as string);

  const fingerprint = settleCountdown(block.map((l) => l.replace(CURSOR_MARK, '').replace(/\s+/g, ' ').trim()))
    .filter((l) => l !== '')
    .join('\n');

  return { kind: isQuestion ? 'question' : 'choice', block, options, numbered, fingerprint };
}

/** The hint row of Antigravity CLI's slash-command menu: drawn like a dialog's, but the agent is idle. */
const AGY_MENU = /\btab Complete\b/;

/**
 * Whether an Antigravity CLI dialog (an approval, the trust check, a question)
 * is up on `text`: its hint row is below the last rule on screen (anywhere,
 * when there is no rule), the slash-command menu left out. At rest or at work
 * agy draws its prompt box last, between two rules, so nothing the
 * conversation shows can be below the last rule; a dialog replaces that box.
 * herdr does not report every agy dialog as blocked (the file-write approval
 * of agy 1.5.30 comes out `done`), so the screen has the last word.
 */
export function agyDialogOpen(text: string): boolean {
  const lines = text.split('\n');
  let lastRule = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (RULE.test(lines[i] as string)) {
      lastRule = i;
      break;
    }
  }
  return lines.slice(lastRule + 1).some((l) => AGY.footer.test(l) && !AGY_MENU.test(l));
}
