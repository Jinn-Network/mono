import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  lstatSync,
  readdirSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflowsDir = resolve(root, '.github/workflows');

const indentOf = (line) => line.match(/^\s*/u)[0].length;
const unquote = (value) => value.trim().replace(/^(['"])(.*)\1$/u, '$2');
// `\s+#` restarts its whitespace scan at every offset, so a line carrying a long run
// of spaces costs quadratic time in a lane that runs on fork pull requests. Consuming
// one whitespace character before the `#` is the same cut and stays linear.
const scalar = (value) => unquote(value.replace(/(?:^|\s)#.*$/u, ''));
const jobKeyPattern = /^(?:"([A-Za-z_][A-Za-z0-9_-]*)"|'([A-Za-z_][A-Za-z0-9_-]*)'|([A-Za-z_][A-Za-z0-9_-]*))$/u;

function mappingKey(line) {
  const match = line.match(/^(\s+)(.+?):(?:\s+&[^\s#]+)?\s*(?:#.*)?$/u);
  if (!match) return null;
  const key = match[2].match(jobKeyPattern);
  return key ? { indent: match[1].length, name: key[1] ?? key[2] ?? key[3] } : null;
}

// Indentation width is a style choice, not a schema rule: two spaces is this
// repository's convention, four is equally valid YAML that Actions runs. Pinning
// the walk to `parentIndent + 2` made every other width resolve zero jobs and
// zero steps, and a job that contributes no steps is indistinguishable here from
// a compliant one — the guard reported green because it had parsed nothing
// (#4219). Derive the child indent from the document instead of assuming it.
function childIndent(lines, parentIndent, from = 1) {
  for (let index = from; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const indent = indentOf(line);
    return indent > parentIndent ? indent : null;
  }
  return null;
}

export function jobRanges(source) {
  const lines = source.split('\n');
  const jobsAt = lines.findIndex((line) => /^jobs:\s*(?:#.*)?$/u.test(line));
  if (jobsAt === -1) return [];

  const jobsIndent = indentOf(lines[jobsAt]);
  let jobIndent = null;
  const starts = [];
  for (let index = jobsAt + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() && indentOf(line) <= jobsIndent) break;
    const key = mappingKey(line);
    if (!key || key.indent <= jobsIndent) continue;
    if (jobIndent === null) jobIndent = key.indent;
    if (key.indent === jobIndent) starts.push({ index, name: key.name });
  }

  return starts.map((start, position) => ({
    name: start.name,
    lines: lines.slice(start.index, starts[position + 1]?.index ?? lines.length),
  }));
}

export function stepsForJob(lines) {
  const jobIndent = indentOf(lines[0]);
  const stepsIndent = childIndent(lines, jobIndent);
  if (stepsIndent === null) return [];
  const stepsPattern = new RegExp(`^\\s{${stepsIndent}}steps:\\s*(?:#.*)?$`, 'u');
  const stepsAt = lines.findIndex((line) => stepsPattern.test(line));
  if (stepsAt === -1) return [];
  // A sequence entry may sit indented under its key or aligned with it; both are
  // ordinary YAML. Take the indent the first `- ` opener actually uses.
  let stepIndent = null;
  const starts = [];
  for (let index = stepsAt + 1; index < lines.length; index += 1) {
    const line = lines[index];
    // Blank lines and whole-line comments carry no structure; a comment sitting at
    // the step indent is not the end of the sequence.
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const indent = indentOf(line);
    const opener = /^\s*-\s+/u.test(line);
    if (stepIndent === null) {
      if (!opener) {
        if (indent <= stepsIndent) break;
        continue;
      }
      if (indent < stepsIndent) break;
      stepIndent = indent;
    }
    if (indent < stepIndent) break;
    if (indent === stepIndent && !opener) break;
    if (indent === stepIndent) starts.push(index);
  }
  return starts.map((start, position) => lines.slice(start, starts[position + 1] ?? lines.length));
}

function propertyValue(lines, property) {
  const stepIndent = indentOf(lines[0]);
  const pattern = new RegExp(
    `^(?:\\s{${stepIndent}}-\\s*|\\s{${stepIndent + 2}})${property}:\\s*(.*)$`,
    'u',
  );
  const at = lines.findIndex((line) => pattern.test(line));
  if (at === -1) return null;
  const match = lines[at].match(pattern);
  if (!['|', '|-', '>', '>-'].includes(match[1].trim())) return scalar(match[1]);

  const propertyIndent = indentOf(lines[at]);
  return blockAfter(lines, at, propertyIndent).join('\n');
}

function blockAfter(lines, at, propertyIndent) {
  const block = [];
  for (let index = at + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() && indentOf(line) <= propertyIndent) break;
    block.push(line);
  }
  return block;
}

function withValues(lines) {
  const stepIndent = indentOf(lines[0]);
  const withPattern = new RegExp(
    `^(?:\\s{${stepIndent}}-\\s*|\\s{${stepIndent + 2}})with:\\s*(?:#.*)?$`,
    'u',
  );
  const withAt = lines.findIndex((line) => withPattern.test(line));
  if (withAt === -1) return new Map();
  const withIndent = indentOf(lines[withAt]);
  // Same lesson as `childIndent` (#4219): pinning the sub-keys to `withIndent + 2`
  // read an empty map out of every workflow written at another width, and an empty
  // `with:` map is indistinguishable here from an absent key.
  const keyIndent = childIndent(lines, withIndent, withAt + 1);
  if (keyIndent === null) return new Map();
  const values = new Map();

  for (let index = withAt + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trimStart().startsWith('#')) continue;
    if (line.trim() && indentOf(line) <= withIndent) break;
    const match = line.match(/^(\s+)([A-Za-z0-9_-]+):\s*(.*)$/u);
    if (!match || match[1].length !== keyIndent) continue;
    const raw = match[3].trim();
    if (!['|', '|-', '>', '>-'].includes(raw)) {
      values.set(match[2], scalar(raw));
      continue;
    }
    values.set(match[2], blockAfter(lines, index, match[1].length)
      .map((entry) => entry.trim())
      .filter((entry) => entry && !entry.startsWith('#'))
      .join('\n'));
  }
  return values;
}

function setupNodeAction(lines) {
  const uses = propertyValue(lines, 'uses');
  return uses?.startsWith('actions/setup-node@') ?? false;
}

// Repository-structure runs this guard before installing dependencies, so keep the
// workflow reader self-contained. Unknown dynamic directories fail closed below;
// finite matrix axes and the repository's package-loop form expand to exact paths.
function defaultsWorkingDirectory(lines, defaultsIndent) {
  if (defaultsIndent === null) return null;
  const defaultsPattern = new RegExp(`^\\s{${defaultsIndent}}defaults:\\s*(?:#.*)?$`, 'u');
  const defaultsAt = lines.findIndex((line) => defaultsPattern.test(line));
  if (defaultsAt === -1) return null;

  const runIndent = childIndent(lines, defaultsIndent, defaultsAt + 1);
  if (runIndent === null) return null;
  const runPattern = new RegExp(`^\\s{${runIndent}}run:\\s*(?:#.*)?$`, 'u');
  const runAt = lines.findIndex((line, index) => index > defaultsAt && runPattern.test(line));
  if (runAt === -1) return null;

  const workingDirectoryIndent = childIndent(lines, runIndent, runAt + 1);
  if (workingDirectoryIndent === null) return null;
  const workingDirectoryPattern = new RegExp(
    `^\\s{${workingDirectoryIndent}}working-directory:\\s*(.+)$`,
    'u',
  );
  for (let index = runAt + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() && indentOf(line) <= runIndent) break;
    const match = line.match(workingDirectoryPattern);
    if (match) return scalar(match[1]);
  }
  return null;
}

function matrixValues(lines, variable) {
  const jobIndent = indentOf(lines[0]);
  const matrixPattern = new RegExp(`^\\s{${jobIndent + 4}}matrix:\\s*(?:#.*)?$`, 'u');
  const matrixAt = lines.findIndex((line) => matrixPattern.test(line));
  if (matrixAt === -1) return [];

  const variableIndent = jobIndent + 6;
  const variablePattern = new RegExp(
    `^\\s{${variableIndent}}${variable}:\\s*(.*)$`,
    'u',
  );
  const variableAt = lines.findIndex((line, index) => index > matrixAt && variablePattern.test(line));
  if (variableAt === -1) return [];
  const raw = lines[variableAt].match(variablePattern)[1].trim();
  if (raw.startsWith('[') && raw.endsWith(']')) {
    return raw.slice(1, -1).split(',').map(scalar).filter(Boolean);
  }

  const itemPattern = new RegExp(`^\\s{${variableIndent + 2}}-\\s+(.+)$`, 'u');
  const values = [];
  for (let index = variableAt + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() && indentOf(line) <= variableIndent) break;
    const match = line.match(itemPattern);
    if (match) values.push(scalar(match[1]));
  }
  return values;
}

// Every expansion here can nest, and a workflow is untrusted input on the pull_request
// lane. An expansion that runs away returns nothing, which the callers already read as
// "could not derive" — the fail-closed direction — rather than exhausting the stack or
// the heap and taking the whole guard down with it.
const maxExpansionDepth = 32;
const maxDirectoryCandidates = 64;

// The candidate cap has to bite while the level is being built, not after. Collecting
// every child with `flatMap` and checking the length afterwards still materializes
// N^K candidates for K nested variables of N values before a single cap returns, so a
// 1.4 KB block of four nested `for` loops ran for seconds and a 5 KB one for hours —
// the crash the cap was meant to prevent, converted into a hang. The in-level cap
// stops that materialization. Linearity of the walk is the other cut: a child that
// expands to nothing ends its parent at once — an overflowed inner level therefore
// propagates up without a sibling being expanded. That second cut is also a
// correctness fix on its own. A child that expands to nothing is underivable, and an
// underivable child makes its parent underivable too: keeping the siblings turned
// `for d in a \`x\`; do (cd $d && yarn install); done` into a confident `a/yarn.lock`
// with the substituted directory silently dropped.
function expandEach(values, expandOne) {
  const expanded = [];
  for (const entry of values) {
    const children = expandOne(entry);
    if (children.length === 0) return [];
    if (expanded.length + children.length > maxDirectoryCandidates) return [];
    expanded.push(...children);
  }
  return expanded;
}

function expandWorkingDirectories(value, jobLines, depth = 0) {
  if (depth > maxExpansionDepth) return [];
  const workspaceExpanded = value.replace(/\$\{\{\s*github\.workspace\s*\}\}/gu, '.');
  const expressionPattern = /\$\{\{\s*matrix\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/u;
  const match = workspaceExpanded.match(expressionPattern);
  if (!match) return workspaceExpanded.includes('${{') ? [] : [workspaceExpanded];

  return expandEach(matrixValues(jobLines, match[1]), (entry) => expandWorkingDirectories(
    workspaceExpanded.replace(expressionPattern, entry),
    jobLines,
    depth + 1,
  ));
}

function repositoryPath(repositoryRoot, ...parts) {
  const absolute = resolve(repositoryRoot, ...parts);
  const insideRoot = relative(repositoryRoot, absolute);
  if (insideRoot.startsWith(`..${sep}`) || insideRoot === '..') return null;
  return insideRoot || '.';
}

// A `run:` scalar keeps the block's own indentation on every line, so a heredoc
// terminator never sits at column 0 and a scan anchored there found none — the
// tokenizer then discarded the whole remainder and every install in it. Compare the
// trimmed line instead, the way the shell does for `<<-`. A terminator that genuinely
// never appears runs the body to the end of the block, which is what the shell does too.
function heredocBodyEnd(run, from, { delimiter, stripped }) {
  let lineStart = from;
  while (lineStart < run.length) {
    let lineEnd = run.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = run.length;
    const line = run.slice(lineStart, lineEnd);
    // Only `<<-` lets the terminator be indented, and only by tabs. Trimming every
    // terminator instead ended the body at the first indented line that happened to
    // equal the delimiter, and ran the rest of that body as commands.
    if ((stripped ? line.replace(/^\t+/u, '') : line) === delimiter) {
      return Math.min(lineEnd + 1, run.length);
    }
    lineStart = lineEnd + 1;
  }
  return run.length;
}

// A `run:` block scalar carries its YAML indentation on every line, but the shell is
// handed the text with that indentation removed — and a heredoc terminator only counts
// at column 0. Strip the common indent so the shell's own rules can be applied verbatim
// instead of approximated.
function dedent(run) {
  const lines = run.split('\n');
  let common = Infinity;
  for (const line of lines) {
    // Spaces only: YAML indentation can never contain a tab, so a leading tab is script
    // content. Counting it as indentation stripped it too, and a `\tE` line the shell
    // never sees at column 0 became a heredoc terminator.
    if (line.trim()) common = Math.min(common, line.match(/^ */u)[0].length);
  }
  return common > 0 && common !== Infinity ? lines.map((line) => line.slice(common)).join('\n') : run;
}

// Inside double quotes a backslash-newline is still a line continuation, so `"ya\
// rn"` is the word `yarn`; inside single quotes it is two literal characters.
const quotedContent = (quote, content) => (quote === '"' ? content.replace(/\\\n/gu, '') : content);

// Shell text is not a regular language, and every regex this guard read it with had
// the same failure mode: an unanticipated form resolved to the WRONG lockfile instead
// of failing closed (#4255). Tokenize once instead. Quotes, escapes, comments, line
// continuations and redirections are consumed here so that no later step has to
// re-guess them, and the scan is linear — the flag-alternation regex it replaces
// backtracked exponentially on a crafted `run:` line.
function shellTokens(indentedRun) {
  const run = dedent(indentedRun);
  const tokens = [];
  const breaks = /[\s;&|()<>]/u;
  const heredocs = [];
  // A cursor, not `shift()`: draining the queue by shifting is a memmove per opener,
  // so a `run:` block of nothing but `<<X` openers cost quadratic time on the same
  // no-timeout, fork-reachable lane the candidate bound below guards.
  let pendingHeredoc = 0;
  let index = 0;
  // Consume one word, honoring the quoting and escaping rules the word branch uses, and
  // report where it ends. Redirection targets and here-string operands are data, so
  // nothing is emitted for them — but a quoted one has to be stepped over whole, or its
  // tail is re-read as a command.
  // One monotone cursor for the whole scan, advanced only when a quote actually needs a
  // line bound. Recomputing `indexOf('\n')` per call made every redirection on a one-line
  // `run:` scalar a fresh scan of the remainder — quadratic, on the same lane the bounds
  // below exist for. `wordEnd` is only ever called at a non-decreasing offset, so the
  // cursor never has to look backwards.
  let newlineAt = run.indexOf('\n');
  const lineEndFrom = (at) => {
    while (newlineAt !== -1 && newlineAt < at) newlineAt = run.indexOf('\n', newlineAt + 1);
    return newlineAt === -1 ? run.length : newlineAt;
  };
  const wordEnd = (from) => {
    let at = from;
    while (at < run.length && !breaks.test(run[at])) {
      const inner = run[at];
      if (inner === '"' || inner === "'") {
        // A quote the line never closes must not swallow the rest of the block: a stray
        // `> "` would hide every install after it, which is the silent direction. A real
        // shell reads such a quote to the end of input and then fails, so stopping at the
        // line costs nothing a working workflow relies on. Scan for the close within the
        // line rather than across the block. The cursor above is already enough to make
        // this linear — `indexOf` searches would cover disjoint forward ranges — but this
        // file has carried three separate superlinear reads, so the bound is kept local
        // and checkable here instead of resting on that argument.
        const lineEnd = lineEndFrom(at);
        let close = -1;
        for (let scan = at + 1; scan < lineEnd; scan += 1) {
          if (run[scan] === inner) { close = scan; break; }
        }
        at = close === -1 ? lineEnd : close + 1;
      } else if (inner === '\\' && at + 1 < run.length) {
        at += 2;
      } else {
        at += 1;
      }
    }
    return at;
  };
  while (index < run.length) {
    const character = run[index];
    if (character === '\\' && run[index + 1] === '\n') {
      index += 2;
    } else if (character === '#' && (index === 0 || /\s/u.test(run[index - 1]))) {
      while (index < run.length && run[index] !== '\n') index += 1;
    } else if (character === '\n' || character === ';') {
      tokens.push({ type: 'separator', kind: 'list' });
      index += 1;
      while (character === '\n' && pendingHeredoc < heredocs.length) {
        const pending = heredocs[pendingHeredoc];
        pendingHeredoc += 1;
        index = heredocBodyEnd(run, index, pending);
      }
    } else if (/\s/u.test(character)) {
      index += 1;
    } else if (character === '(' || character === ')') {
      tokens.push({ type: character });
      index += 1;
    } else if (character === '&' && run[index + 1] === '>') {
      // `&>` and `&>>` send both streams to a file. They are a redirection, not a
      // background operator, so `cd app &> /dev/null` is a foreground `cd`.
      index += run[index + 2] === '>' ? 3 : 2;
      while (index < run.length && /[^\S\n]/u.test(run[index])) index += 1;
      index = wordEnd(index);
    } else if (character === '&' || character === '|') {
      // `&&` and `||` join the commands of one list. A lone `|` (or `|&`, which pipes stderr
      // too) joins the commands of one pipeline, each of which runs in a subshell. A lone `&`
      // sends everything since the last `;` or newline to the background.
      const doubled = run[index + 1] === character;
      const kind = doubled ? 'and-or' : character === '|' ? 'pipe' : 'background';
      tokens.push({ type: 'separator', kind });
      index += doubled || (character === '|' && run[index + 1] === '&') ? 2 : 1;
    } else if (character === '<' && run[index + 1] === '<') {
      index += 2;
      const stripped = run[index] === '-';
      if (stripped) index += 1;
      while (index < run.length && /[^\S\n]/u.test(run[index])) index += 1;
      let delimiter = '';
      while (index < run.length && !breaks.test(run[index])) {
        const inner = run[index];
        if (inner === '"' || inner === "'") {
          // Unbounded for the same reason as the word branch below: a delimiter quote that
          // never closes is a shell syntax error, not a shape a working workflow uses (#4414).
          const close = run.indexOf(inner, index + 1);
          const content = close === -1 ? run.slice(index + 1) : run.slice(index + 1, close);
          delimiter += quotedContent(inner, content);
          index = close === -1 ? run.length : close + 1;
        } else if (inner === '\\' && run[index + 1] === '\n') {
          // A line continuation joins the delimiter across lines rather than adding to it.
          index += 2;
        } else if (inner === '\\' && index + 1 < run.length) {
          // `<<\EOF` is the POSIX spelling of `<<'EOF'`: the backslash quotes the next
          // character and is not part of the delimiter. Recording `\EOF` meant the real
          // terminator never matched and the "body" ran to the end of the block, hiding
          // every install after it — the same word rule below, applied here.
          delimiter += run[index + 1];
          index += 2;
        } else {
          delimiter += inner;
          index += 1;
        }
      }
      // Two shapes reach here with no delimiter, and neither opens a body. `<<` alone is
      // a shell syntax error; `<<<` is a here-string, whose operand is data the command
      // reads — the third `<` stops the delimiter scan, then the redirection branch below
      // consumes the operand. Queueing an empty delimiter ran the "body" to the first
      // blank line or to the end of the block, hiding every install behind it, and three
      // of this repository's workflows already use a here-string.
      if (delimiter !== '') heredocs.push({ delimiter, stripped });
    } else if (character === '<' || character === '>') {
      // A redirection and its target say nothing about the command's arguments, and
      // the file-descriptor number in `2>&1` is not one either.
      if (tokens.at(-1)?.type === 'word' && /^\d+$/u.test(tokens.at(-1).value)) tokens.pop();
      index += run[index + 1] === '>' ? 2 : 1;
      // `>|` forces the redirection past `noclobber`; its `|` is not a pipe.
      if (character === '>' && run[index] === '|' && run[index + 1] !== '|') index += 1;
      while (index < run.length && /[^\S\n]/u.test(run[index])) index += 1;
      if (run[index] === '&' && run[index + 1] !== '&') index += 1;
      index = wordEnd(index);
    } else {
      let word = '';
      while (index < run.length && !breaks.test(run[index])) {
        const inner = run[index];
        if (inner === '"' || inner === "'") {
          // Deliberately unbounded, unlike `wordEnd` above: a quote this line never closes
          // reads to the end of the block. A real shell does the same and then fails the
          // step on an unexpected EOF, so the words swallowed here are words that never run.
          // `wordEnd` is bounded because a redirection target is data, and a stray quote in
          // one hid every install after it in a block that otherwise ran; a command word
          // has no such case. The cost is one forward `indexOf`, and the cursor then jumps
          // to the end of input, so the scan stays linear (#4414).
          const close = run.indexOf(inner, index + 1);
          const content = close === -1 ? run.slice(index + 1) : run.slice(index + 1, close);
          word += quotedContent(inner, content);
          index = close === -1 ? run.length : close + 1;
        } else if (inner === '\\' && run[index + 1] === '\n') {
          // A line continuation, not a quoted newline: `ya\<newline>rn` is `yarn`.
          index += 2;
        } else if (inner === '\\' && index + 1 < run.length) {
          word += run[index + 1];
          index += 2;
        } else {
          word += inner;
          index += 1;
        }
      }
      tokens.push({ type: 'word', value: word });
    }
  }
  return tokens;
}

// `yarn` with no verb is `yarn install` in Yarn 4, so a verb-less invocation counts —
// except when its flags say it only reports something.
const informationalYarnFlags = new Set(['--version', '-v', '--help', '-h']);

// Tokens that sit in front of the real command without being it. `do` and `{` matter
// because the repository's own package-loop form writes the whole loop on one line.
// Option-shaped words after a prefix (`sudo -E`, `nice -n 10`, `timeout 300`) are
// stepped over too, so the prefix's own arguments do not become the command name.
//
// The set is not closed and cannot be: any wrapper it does not list makes whatever
// follows the command name. Left there, a wrapped install was simply invisible —
// `xvfb-run yarn install` imposed no cache requirement at all, the silent direction.
// So an unknown command whose later words spell an explicit Yarn install is read as
// underivable in `finish()` below: the job goes red with "could not derive" rather than
// green. Explicit, because a bare `yarn` is only an install when it is the command:
// `npm install -g yarn` and `corepack enable yarn` name `yarn` without running it.
//
// Accepted limits. In the safe direction: `echo yarn install` is underivable, and so
// is a prefix whose argument is not option-shaped — `sudo -u runner -E yarn install`
// leaves `runner` as the command name. In the WRONG direction: a wrapper that is a
// separate process (`env cd app`, `timeout 300 cd app`) runs its `cd` in a child and
// the shell stays put, while this walk follows it into `app` (#4570); and a verb-less
// `yarn` behind an unlisted wrapper (`nohup yarn`) is indistinguishable from `which
// yarn`, so it imposes nothing (#4567).
const commandPrefixes = new Set([
  'do', '{', '!', 'time', 'env', 'sudo', 'command', 'exec', 'nice', 'npx',
  'timeout', 'corepack', 'builtin', 'xvfb-run',
]);
const prefixArgumentPattern = /^(?:-|\d)/u;
// Constructs whose branch this walk does not model. A `cd` under one of them may or may
// not have run, so the directory becomes underivable rather than a guess.
//
// Accepted limits, and unlike the `enablesCorepack` ones below these are NOT in the safe
// direction — each can name a wrong lockfile — so they are recorded rather than excused.
// All three need real control-flow scoping, which a single-pass walk cannot give them:
//   - `cd` in a loop body that is not subshelled resolves to siblings rather than to the
//     nesting a real shell accumulates across iterations (`for d in a b; do cd $d` gives
//     `a` and `b`, never `a/b`). The form this repository actually uses wraps the body in
//     `( … )`, which the walk scopes correctly.
//   - `[ -d app ] && cd app` and `test -d x || cd other` apply unconditionally, because
//     `&&` and `||` reach here as plain separators. They cannot simply be nulled: the
//     canonical good form the guard must resolve is `cd app && yarn install`.
//   - `for` is absent from this set on purpose, so that a `for` whose `do` sits on the
//     next line leaves its body's `cd` unconditional as well.
// A fourth is the group form of two shapes the walk does model. A `cd` on either side of a `|`,
// or in a list ended by `&`, runs in a subshell and leaves the shell where it was; the walk
// knows that for `cd app | cat` and `cd app &`. A brace group or loop piped or backgrounded as
// a whole, `{ cd app; } | cat` or `for d in a; do cd $d; done &`, is not modeled: the `|` or
// `&` lands on `}` or `done`, and the walk does not match that back to where the group began.
const unmodeledKeywords = new Set([
  'if', 'elif', 'else', 'then', 'while', 'until', 'case',
  // `done` closes a loop whose last iteration decides where the shell ends up.
  'done',
]);

// `yarn@4` (as `corepack yarn@4` or `npx yarn@1` spell it) is still Yarn.
const isYarn = (word) => /^yarn(?:@[^/]*)?$/u.test(word.split('/').pop());

// Read the words after `yarn`: whether they name an install, and any `--cwd` they pass.
function yarnInvocation(rest) {
  const flags = [];
  const args = [];
  let cwd = null;
  let endOfFlags = false;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (endOfFlags || !token.startsWith('-')) {
      args.push(token);
    } else if (token === '--') {
      endOfFlags = true;
    } else if (token === '--cwd') {
      cwd = rest[index + 1] ?? '';
      index += 1;
    } else if (token.startsWith('--cwd=')) {
      cwd = token.slice('--cwd='.length);
    } else {
      flags.push(token);
    }
  }
  const isInstall = args.length === 0
    ? !flags.some((flag) => informationalYarnFlags.has(flag))
    : args[0] === 'install';
  return { isInstall, cwd, verbless: args.length === 0 };
}

// The same stack with every entry unknown, for a branch the walk does not model.
function unknownEntries(stack) {
  let depth = 0;
  for (let node = stack; node !== null; node = node.rest) depth += 1;
  let unknown = null;
  for (let level = 0; level < depth; level += 1) unknown = { directories: null, rest: unknown };
  return unknown;
}

// Walk the tokens the way the shell walks them, tracking the working directory across
// `cd`/`pushd`/`popd` and scoping it to `( … )`. Each Yarn install contributes the
// directory candidates in force where it appears, or `null` when the walk lost track —
// `null` becomes "could not derive", which is the only safe direction here.
function shellInstallDirectories(run, loopValues) {
  const installs = [];
  const scopes = [];
  let directories = ['.'];
  let previous = ['.'];
  // The `pushd` stack is a linked list, `{ directories, rest }` or `null` when empty. The walk
  // remembers it at the start of every list (see `listStart`), and a reference is all that
  // takes; copying an array there made a run of `pushd` lines quadratic.
  let pushdStack = null;
  let command = [];

  const join = (base, entry) => {
    if (entry === '.') return base;
    return base === '.' ? entry : `${base}/${entry}`;
  };
  const move = (target) => {
    if (directories === null) return;
    // `$GITHUB_WORKSPACE` is an absolute reset to the repository root, not "stay here":
    // joined onto the current directory it left `cd b; cd "$GITHUB_WORKSPACE"; yarn
    // install` naming `b/yarn.lock`, a satisfiable wrong answer.
    if (workspaceRootPattern.test(target)) {
      previous = directories;
      directories = ['.'];
      return;
    }
    const expanded = expandShellWorkingDirectories(target, loopValues);
    if (expanded.length === 0) {
      directories = null;
      return;
    }
    const next = [...new Set(directories.flatMap(
      (base) => expanded.map((entry) => join(base, entry)),
    ))];
    previous = directories;
    // Each `cd` through a loop variable multiplies the candidate set. Left unbounded a
    // twenty-line `run:` block exhausts the heap, and this guard runs on every pull
    // request — including from a fork — in a job that carries no timeout.
    directories = next.length > maxDirectoryCandidates ? null : next;
  };

  // `detached` is a command that runs in a subshell of its own, because it sits on either side
  // of a `|`. Its `cd`, `pushd` and `popd` move that subshell and leave the shell where it
  // was; whatever else it does is read as usual.
  const finish = (detached = false) => {
    const words = command;
    command = [];
    let at = 0;
    let conditional = false;
    // A keyword's branch is not modeled, so it loses the directory — but the words after
    // it are still a command: `if ! yarn install; then` runs the install.
    for (;;) {
      while (at < words.length
        && (commandPrefixes.has(words[at]) || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[at]))) {
        // `command -v yarn` only reports where `yarn` is; nothing runs. Stepped over as
        // an option it left a verb-less `yarn` as the command name — an install. The
        // options may be split (`command -p -v`), so every one of them is read.
        if (words[at] === 'command') {
          for (let option = at + 1; /^-[pvV]+$/u.test(words[option] ?? ''); option += 1) {
            if (/[vV]/u.test(words[option])) return;
          }
        }
        at += 1;
        while (at < words.length && prefixArgumentPattern.test(words[at])) at += 1;
      }
      if (!unmodeledKeywords.has(words[at])) break;
      // The branch is unmodeled, so the directory is unknown — and so is
      // whatever `cd -` or `popd` would restore. Leaving `previous` and the
      // pushd stack as known directories made a later `popd` / `cd -` on its
      // own line answer with the root lockfile (#4612).
      directories = null;
      previous = null;
      pushdStack = unknownEntries(pushdStack);
      conditional = true;
      at += 1;
    }
    const [name, ...rest] = words.slice(at);
    if (name === undefined) return;
    if (detached && (name === 'cd' || name === 'pushd' || name === 'popd')) return;
    if (conditional && (name === 'cd' || name === 'pushd' || name === 'popd')) {
      // A directory change that may or may not have run: `then popd` or `then cd -` must
      // not restore a known directory, and whatever `cd -` or a later `popd` would return
      // to now depends on the branch too.
      directories = null;
      previous = null;
      pushdStack = unknownEntries(pushdStack);
      if (name === 'pushd') pushdStack = { directories: null, rest: pushdStack };
      return;
    }
    if (name === 'cd' || name === 'pushd') {
      if (name === 'pushd') pushdStack = { directories, rest: pushdStack };
      // `cd -P app` resolves symlinks physically; the option says how to get there, not
      // where. Taken as the target it named `-P/yarn.lock`.
      let targetAt = 0;
      while (targetAt < rest.length && /^-[LPe@]+$/u.test(rest[targetAt])) targetAt += 1;
      const separated = rest[targetAt] === '--';
      const target = separated ? rest[targetAt + 1] : rest[targetAt];
      if (target === undefined) directories = null;
      else if (target === '-' && !separated) [directories, previous] = [previous, directories];
      // `~` belongs to the shell, and an absolute path is not under the directory the
      // walk is in: joined onto it, `cd b; cd /abs` named `b/abs/yarn.lock`.
      else if (target.startsWith('~') || target.startsWith('/')) directories = null;
      else move(target);
      return;
    }
    if (name === 'popd') {
      directories = pushdStack === null ? null : pushdStack.directories;
      if (pushdStack !== null) pushdStack = pushdStack.rest;
      return;
    }
    const bareYarn = (word) => word.split('/').pop() === 'yarn';
    // `npx -p yarn@4 yarn install`: the versioned word is the prefix's value, and the bare
    // `yarn` after it is the command — so this is the wrapper case, not a Yarn call.
    if (!isYarn(name) || (!bareYarn(name) && rest.some(bareYarn))) {
      // An unlisted wrapper around an install (see `commandPrefixes`). Only an
      // explicit install matters: `env -u TOKEN yarn test` leaves `TOKEN` as the name
      // and must impose nothing, exactly as a bare `yarn test` imposes nothing — and
      // `which yarn` names `yarn` without running it, so a verb-less `yarn` here is
      // an install only when `--cwd` says so.
      // Prefer a later bare `yarn` so `npx -p yarn@4 yarn install` is the wrapper case;
      // a versioned word still counts when it is the only Yarn token (`some-wrapper
      // yarn@4 install`). `corepack prepare yarn@4.13.0 --activate` is verb-less and
      // has no `--cwd`, so it imposes nothing.
      const wrappedBare = rest.findIndex(bareYarn);
      const wrapped = wrappedBare !== -1 ? wrappedBare : rest.findIndex(isYarn);
      if (wrapped === -1) return;
      const invocation = yarnInvocation(rest.slice(wrapped + 1));
      if (invocation.isInstall && (!invocation.verbless || invocation.cwd !== null)) {
        installs.push(null);
      }
      return;
    }

    const { isInstall, cwd } = yarnInvocation(rest);
    if (!isInstall) return;
    if (cwd !== null && workspaceRootPattern.test(cwd)) {
      installs.push(directories === null ? null : ['.']);
      return;
    }
    const targets = cwd === null ? ['.'] : expandShellWorkingDirectories(cwd, loopValues);
    if (directories === null || targets.length === 0 || cwd === '') {
      installs.push(null);
      return;
    }
    const resolved = [...new Set(directories.flatMap(
      (base) => targets.map((entry) => join(base, entry)),
    ))];
    installs.push(resolved.length > maxDirectoryCandidates ? null : resolved);
  };

  // Where the shell was when the current list began: after the last `;`, newline, `&`, or
  // parenthesis. A list ended by `&` runs in the background, in a subshell, so nothing it
  // changed reaches the shell that goes on to the next line.
  let listStart = { directories, previous, pushdStack };
  const startList = () => {
    listStart = { directories, previous, pushdStack };
  };
  let afterPipe = false;

  for (const token of shellTokens(run)) {
    if (token.type === 'word') {
      command.push(token.value);
    } else if (token.type === '(') {
      finish();
      scopes.push({ directories, previous, pushdStack });
      pushdStack = null;
      afterPipe = false;
      startList();
    } else if (token.type === ')') {
      finish();
      const scope = scopes.pop();
      if (scope !== undefined) ({ directories, previous, pushdStack } = scope);
      afterPipe = false;
      startList();
    } else {
      // A newline after `|` continues the pipeline, so the next command is still part of it.
      const continuesPipeline = afterPipe && command.length === 0 && token.kind === 'list';
      finish(afterPipe || token.kind === 'pipe');
      afterPipe = token.kind === 'pipe' || continuesPipeline;
      if (token.kind === 'background') ({ directories, previous, pushdStack } = listStart);
      if (token.kind === 'list' || token.kind === 'background') startList();
    }
  }
  finish(afterPipe);
  return installs;
}

// The indentation before `for` is `[^\S\n]*`, not `\s*`. `(?:^|\n)` already anchors the
// match at the start of the line, so the indentation is the whitespace that is not itself a
// newline; letting `\s*` cross newlines restarted the scan at every blank line, which is
// quadratic in a block of them (#4414). The trailing `;\s*do` stays wide on purpose: a `do`
// on the line after the `;` is a loop header too.
export const loopHeaderPattern = /(?:^|\n)[^\S\n]*for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;\n]+);\s*do/gu;

export function shellLoopValues(run) {
  const commands = run.split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n')
    .replace(/\\\s*\n\s*/gu, ' ');
  const values = new Map();
  for (const match of commands.matchAll(loopHeaderPattern)) {
    const entries = match[2].trim().split(/\s+/u).map(unquote).filter(Boolean);
    // Glob / substitution / brace values are refused at expansion (`expandShellWorkingDirectories`
    // returns nothing for them), the same cut a command substitution already takes. Collecting
    // them here and dropping them later is equivalent to skipping the loop; skipping here would
    // let a revert of the expansion refusal go green.
    values.set(match[1], entries);
  }
  return values;
}

// The whole-value spellings of the repository root. They are absolute, so the callers
// that compose directories handle them before expansion rather than mapping them to `.`
// here, where `.` would be joined onto whatever directory the walk is already in.
const workspaceRootPattern = /^(?:\$\{?GITHUB_WORKSPACE\}?|\$\{\{\s*github\.workspace\s*\}\})$/u;

function expandShellWorkingDirectories(value, loopValues, depth = 0) {
  if (depth > maxExpansionDepth) return [];
  const variablePattern = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/u;
  const match = value.match(variablePattern);
  // A command substitution, a glob or a brace expansion names a directory only the
  // runner can resolve. Returning the literal text answered confidently and wrongly —
  // `cd $(echo app)` required `$/yarn.lock`, a path no checkout can contain, while
  // dropping the requirement on the directory the install really runs in. Reading it as
  // underivable is the same cut `shellLoopValues` already makes for a loop's values.
  if (!match) return /[$`*?[\]{}]/u.test(value) ? [] : [value];

  const values = loopValues.get(match[1] ?? match[2]) ?? [];
  return expandEach(values, (entry) => expandShellWorkingDirectories(
    value.replace(variablePattern, entry),
    loopValues,
    depth + 1,
  ));
}

function yarnInstallLockfiles(step, jobLines, inheritedWorkingDirectory, repositoryRoot) {
  const run = propertyValue(step, 'run');
  if (run === null) return { found: false, lockfiles: [], unresolved: false };

  const installs = shellInstallDirectories(run, shellLoopValues(run));
  if (installs.length === 0) return { found: false, lockfiles: [], unresolved: false };

  const stepWorkingDirectory = propertyValue(step, 'working-directory');
  const workingDirectory = stepWorkingDirectory ?? inheritedWorkingDirectory ?? '.';
  const workingDirectories = expandWorkingDirectories(workingDirectory, jobLines);
  const lockfiles = [];
  let unresolved = workingDirectories.length === 0;

  for (const commandWorkingDirectories of installs) {
    if (commandWorkingDirectories === null) {
      unresolved = true;
      continue;
    }
    for (const base of workingDirectories) {
      for (const commandDirectory of commandWorkingDirectories) {
        const project = repositoryPath(repositoryRoot, base, commandDirectory);
        if (project === null) {
          unresolved = true;
          continue;
        }
        lockfiles.push(project === '.' ? 'yarn.lock' : `${project}/yarn.lock`);
      }
    }
  }

  return { found: true, lockfiles: [...new Set(lockfiles)], unresolved };
}

// `actions/setup-node` resolves the Yarn cache folder by shelling out to whatever `yarn`
// is on PATH inside the setup-node step itself. On the runner image that is the bundled
// global Yarn 1, which refuses any project declaring `packageManager: yarn@4.13.0`. The
// cache therefore only works when Corepack is enabled by an earlier step in the same job.
//
// Accepted limits, both in the safe direction: this is a text check over the `run:`
// scalar, so `corepack enable` inside a heredoc counts even though it only writes a
// file; and a step whose `if:` is a runtime expression counts even though it may not
// run. Over-counting yields a red job on the runner, never a silent cache miss. A
// literal `if: false` is excluded below because that one is decidable here.
function enablesCorepack(step) {
  const run = propertyValue(step, 'run');
  if (run === null) return false;
  const condition = propertyValue(step, 'if');
  if (condition !== null && /^(?:false|\$\{\{\s*false\s*\}\})$/u.test(condition.trim())) {
    return false;
  }
  return run
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .some((line) => /(?:^|[;&|(]|\s)corepack\s+enable(?:\s|$)/u.test(line));
}

// CRLF is valid in a YAML file Actions runs. Left in place, every walk here splits
// on `\n` and carries a trailing `\r` into each line, so no anchored pattern matches
// and the workflow silently resolves zero steps (#4219).
function readWorkflow(directory, workflowName) {
  return readFileSync(join(directory, workflowName), 'utf8').replace(/\r\n/gu, '\n');
}

export function yarnCacheViolations(directory = workflowsDir, repositoryRoot = root) {
  const violations = [];
  const workflowNames = readdirSync(directory)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();

  for (const workflowName of workflowNames) {
    const source = readWorkflow(directory, workflowName);
    const sourceLines = source.split('\n');
    const jobsAt = sourceLines.findIndex((line) => /^jobs:\s*(?:#.*)?$/u.test(line));
    const workflowWorkingDirectory = defaultsWorkingDirectory(sourceLines.slice(0, jobsAt), 0);
    for (const job of jobRanges(source)) {
      const steps = stepsForJob(job.lines);
      for (let index = 0; index < steps.length; index += 1) {
        if (!setupNodeAction(steps[index])) continue;
        if (withValues(steps[index]).get('cache') !== 'yarn') continue;
        if (steps.slice(0, index).some(enablesCorepack)) continue;
        violations.push(
          `${workflowName} job ${job.name}: corepack enable must run before the setup-node step that caches Yarn`,
        );
      }
      const jobWorkingDirectory = defaultsWorkingDirectory(
        job.lines,
        childIndent(job.lines, indentOf(job.lines[0])),
      ) ?? workflowWorkingDirectory;
      for (let index = 0; index < steps.length; index += 1) {
        if (!setupNodeAction(steps[index])) continue;
        const installs = steps.slice(index + 1)
          .map((step) => yarnInstallLockfiles(step, job.lines, jobWorkingDirectory, repositoryRoot))
          .filter((install) => install.found);
        if (installs.length === 0) continue;

        const location = `${workflowName} job ${job.name}`;
        const values = withValues(steps[index]);
        const remoteCheckoutLockfiles = steps.slice(0, index)
          .filter((step) => propertyValue(step, 'uses')?.startsWith('actions/checkout@'))
          .map((step) => withValues(step))
          .filter((checkout) => checkout.get('repository') && checkout.get('path'))
          .map((checkout) => relative(
            repositoryRoot,
            resolve(repositoryRoot, checkout.get('path'), 'yarn.lock'),
          ))
          .filter((dependencyPath) => !dependencyPath.startsWith(`..${sep}`) && dependencyPath !== '..');
        if (values.get('cache') !== 'yarn') {
          violations.push(`${location}: setup-node must declare cache: yarn`);
        }

        const paths = (values.get('cache-dependency-path') ?? '')
          .split('\n')
          .map((entry) => entry.trim())
          .filter(Boolean);
        if (paths.length === 0) {
          violations.push(`${location}: setup-node must declare cache-dependency-path`);
          continue;
        }
        if (new Set(paths).size !== paths.length) {
          violations.push(`${location}: cache-dependency-path entries must be deduplicated`);
        }
        if (installs.some((install) => install.unresolved)) {
          violations.push(`${location}: could not derive every Yarn install project lockfile`);
        }
        const requiredPaths = [...new Set(installs.flatMap((install) => install.lockfiles))];
        for (const requiredPath of requiredPaths) {
          if (!paths.includes(requiredPath)) {
            violations.push(`${location}: setup-node must cache ${requiredPath}`);
          }
        }
        for (const dependencyPath of paths) {
          const absolute = resolve(repositoryRoot, dependencyPath);
          const insideRoot = relative(repositoryRoot, absolute);
          if (insideRoot.startsWith(`..${sep}`) || insideRoot === '..' || dependencyPath.startsWith('/')) {
            violations.push(`${location}: cache dependency path must stay inside the repository: ${dependencyPath}`);
          } else if (basename(dependencyPath) !== 'yarn.lock') {
            violations.push(`${location}: cache dependency path is not an existing lockfile: ${dependencyPath}`);
            // The containment check above is string math over the declared path, so it
            // is blind to links. `lstatSync` refuses a lockfile that is itself a
            // symlink; re-deriving containment from the real path refuses one reached
            // through a symlinked parent directory.
          } else if ((!existsSync(absolute)
            || !lstatSync(absolute).isFile()
            || repositoryPath(realpathSync(repositoryRoot), realpathSync(absolute)) === null)
            && !remoteCheckoutLockfiles.includes(dependencyPath)) {
            violations.push(`${location}: cache dependency path is not an existing lockfile: ${dependencyPath}`);
          }
        }
      }
    }
  }
  return violations;
}

// The walks above can only report on steps they resolve, and a job they resolve
// nothing from looks exactly like a compliant one. This counts `actions/setup-node`
// two ways — the raw text of the file, and the steps the walk actually returned —
// so any future workflow shape the walk cannot see fails loudly by name instead of
// passing silently (#4219).
export function setupNodeStepCoverage(directory = workflowsDir) {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort()
    .map((workflowName) => {
      const source = readWorkflow(directory, workflowName);
      // A flow-style sequence entry (`- { uses: actions/setup-node@v7 }`) is legal
      // YAML that Actions runs and that the block walk cannot see. Counting it here
      // is what stops the two sides agreeing with each other about a shape neither
      // one parses.
      const declared = source
        .split('\n')
        .filter((line) => /^\s*(?:-\s+)?uses:\s*["']?actions\/setup-node@/u.test(line)
          || /^\s*-\s*\{.*\buses:\s*["']?actions\/setup-node@/u.test(line))
        .length;
      const resolved = jobRanges(source)
        .flatMap((job) => stepsForJob(job.lines))
        .filter(setupNodeAction)
        .length;
      return { workflow: workflowName, declared, resolved };
    });
}

// Corepack picks the Yarn version from the directory `yarn` starts in, before Yarn
// reads `--cwd`. The repository root has no package.json, so a step that runs
// `yarn --cwd <project>` from there gets Yarn 1, which refuses a project pinned to Yarn 4.
export function rootYarnCwdSteps(directory = workflowsDir) {
  const violations = [];
  for (const workflowName of readdirSync(directory).filter((name) => /\.ya?ml$/u.test(name)).sort()) {
    const source = readWorkflow(directory, workflowName);
    const sourceLines = source.split('\n');
    const jobsAt = sourceLines.findIndex((line) => /^jobs:\s*(?:#.*)?$/u.test(line));
    const workflowWorkingDirectory = defaultsWorkingDirectory(sourceLines.slice(0, jobsAt), 0);
    for (const job of jobRanges(source)) {
      const jobWorkingDirectory = defaultsWorkingDirectory(
        job.lines,
        childIndent(job.lines, indentOf(job.lines[0])),
      ) ?? workflowWorkingDirectory;
      for (const step of stepsForJob(job.lines)) {
        const run = (propertyValue(step, 'run') ?? '').replace(/^\s*#.*$/gmu, '');
        const startsIn = propertyValue(step, 'working-directory') ?? jobWorkingDirectory ?? '.';
        if (!/(?:^|[\s;&|("`])yarn\b[^\n;&|]*[ \t]--cwd\b/mu.test(run)) continue;
        if (!['.', './', '${{ github.workspace }}'].includes(startsIn)) continue;
        violations.push(`${workflowName} job ${job.name}: yarn --cwd runs from the repository root, outside any Yarn pin`);
      }
    }
  }
  return violations;
}

test('no step runs yarn --cwd from the repository root', () => {
  assert.deepEqual(rootYarnCwdSteps(), []);
});

test('guard rejects yarn --cwd from the repository root, in a run line or a command substitution', () => {
  const violation = 'net-liveness.yml job net-liveness: yarn --cwd runs from the repository root, outside any Yarn pin';
  withWorkflowMutation('net-liveness.yml', (source) => source.replace(
    '        working-directory: operator\n        run: yarn install --immutable\n',
    '        run: yarn --cwd operator install --immutable\n',
  ), (fixtureWorkflows) => {
    assert.deepEqual(rootYarnCwdSteps(fixtureWorkflows), [violation]);
  });
  withWorkflowMutation('net-liveness.yml', (source) => source
    .replace('        id: probe\n        working-directory: operator\n', '        id: probe\n')
    .replace('"$(yarn net-liveness 2>&1)"', '"$(yarn --cwd operator net-liveness 2>&1)"'),
  (fixtureWorkflows) => {
    assert.deepEqual(rootYarnCwdSteps(fixtureWorkflows), [violation]);
  });
});

test('guard rejects other spellings of yarn --cwd from the repository root', () => {
  for (const command of [
    'yarn install --cwd operator',
    'yarn --silent --cwd operator net-liveness',
    'yarn run --cwd operator net-liveness',
    'yarn  --cwd operator net-liveness',
    'OUTPUT=`yarn --cwd operator net-liveness`',
    '"yarn" --cwd operator net-liveness',
  ]) {
    withWorkflowMutation('net-liveness.yml', (source) => source.replace(
      '        working-directory: operator\n        run: yarn install --immutable\n',
      `        run: |\n          ${command}\n`,
    ), (fixtureWorkflows) => {
      assert.equal(rootYarnCwdSteps(fixtureWorkflows).length, 1, command);
    });
  }
});

test('setup-node caches every later Yarn install with existing lockfiles', () => {
  assert.deepEqual(yarnCacheViolations(), []);
});

test('the workflow walk resolves every setup-node step present in the source', () => {
  const blind = setupNodeStepCoverage()
    .filter(({ declared, resolved }) => declared !== resolved)
    .map(({ workflow, declared, resolved }) => `${workflow}: ${declared} in source, ${resolved} walked`);
  assert.deepEqual(blind, []);
});

test('coverage counting catches a workflow shape the walk cannot see', () => {
  const fixtureWorkflows = mkdtempSync(join(tmpdir(), 'jinn-workflow-yarn-cache-coverage-'));
  try {
    // `steps:` with its sequence entries aligned to the key rather than indented
    // under it: ordinary YAML, and the shape the pre-#4219 walk resolved as empty.
    writeFileSync(join(fixtureWorkflows, 'aligned.yml'), `name: aligned fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
    - run: corepack enable
    - uses: actions/setup-node@v7
      with:
        node-version: 22
    - run: yarn install --immutable
`);
    assert.deepEqual(setupNodeStepCoverage(fixtureWorkflows), [
      { workflow: 'aligned.yml', declared: 1, resolved: 1 },
    ]);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureWorkflows).join('\n'),
      /must declare cache: yarn/u,
    );
  } finally {
    rmSync(fixtureWorkflows, { recursive: true, force: true });
  }
});

test('the walk reads four-space and CRLF workflows', () => {
  const fixtureWorkflows = mkdtempSync(join(tmpdir(), 'jinn-workflow-yarn-cache-shape-'));
  const body = `name: shape fixture
jobs:
    verify:
        runs-on: ubuntu-latest
        steps:
            - run: corepack enable
            - uses: actions/setup-node@v7
              with:
                  node-version: 22
                  cache: yarn
            - run: yarn install --immutable
`;
  try {
    writeFileSync(join(fixtureWorkflows, 'four-space.yml'), body);
    writeFileSync(join(fixtureWorkflows, 'crlf.yml'), body.replace(/\n/gu, '\r\n'));
    assert.deepEqual(setupNodeStepCoverage(fixtureWorkflows), [
      { workflow: 'crlf.yml', declared: 1, resolved: 1 },
      { workflow: 'four-space.yml', declared: 1, resolved: 1 },
    ]);
    // `cache: yarn` sits in a four-space `with:` block. Its absence from the
    // violations proves the map was read; before #4253 the block resolved empty and
    // this fixture passed for the narrower reason that it saw no keys at all.
    const violations = yarnCacheViolations(fixtureWorkflows, fixtureWorkflows);
    assert.deepEqual(violations, [
      'crlf.yml job verify: setup-node must declare cache-dependency-path',
      'four-space.yml job verify: setup-node must declare cache-dependency-path',
    ]);
  } finally {
    rmSync(fixtureWorkflows, { recursive: true, force: true });
  }
});

function fixtureWorkflow(setupWith) {
  return `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
${setupWith}
      - run: yarn install --immutable
        working-directory: app
`;
}

function withFixture(run) {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'jinn-workflow-yarn-cache-'));
  const fixtureWorkflows = join(fixtureRoot, '.github/workflows');
  mkdirSync(join(fixtureRoot, 'app'), { recursive: true });
  mkdirSync(fixtureWorkflows, { recursive: true });
  writeFileSync(join(fixtureRoot, 'app/yarn.lock'), 'fixture lockfile\n');
  try {
    run({ fixtureRoot, fixtureWorkflows });
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

function withWorkflowMutation(workflowName, mutate, run) {
  const fixtureWorkflows = mkdtempSync(join(tmpdir(), 'jinn-workflow-yarn-cache-mutation-'));
  const source = readFileSync(join(workflowsDir, workflowName), 'utf8');
  const mutant = mutate(source);
  assert.notEqual(mutant, source, `mutation did not change ${workflowName}`);
  writeFileSync(join(fixtureWorkflows, workflowName), mutant);
  try {
    run(fixtureWorkflows);
  } finally {
    rmSync(fixtureWorkflows, { recursive: true, force: true });
  }
}

test('guard rejects a setup-node step missing Yarn cache configuration', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), fixtureWorkflow(
      '          node-version: 22\n          cache-dependency-path: app/yarn.lock',
    ));
    assert.match(yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'), /cache: yarn/u);
  });
});

test('guard rejects cache dependency paths that do not exist', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), fixtureWorkflow(
      '          node-version: 22\n          cache: yarn\n          cache-dependency-path: missing/yarn.lock',
    ));
    assert.match(yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'), /not an existing lockfile/u);
  });
});

test('guard does not treat a nested checkout path as proof that a lockfile exists', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          path: dependency
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: dependency/yarn.lock
      - run: yarn install --immutable
`);
    assert.match(yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'), /not an existing lockfile/u);
  });
});

test('guard accepts a lockfile supplied by an external repository checkout', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          repository: Jinn-Network/autopilot
          path: .autopilot-pin
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: .autopilot-pin/yarn.lock
      - run: yarn install --immutable
        working-directory: .autopilot-pin
`);
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), []);
  });
});

test('guard reads step properties at their YAML depth', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - name: Set up Node
        env:
          uses: not-an-action
        uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: yarn install --immutable
        working-directory: app
`);
    assert.match(yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'), /cache: yarn/u);
  });
});

test('guard does not mistake nested step data or shell comments for executable workflow structure', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - name: Document an action
        env:
          uses: actions/setup-node@v7
        run: |
          # yarn install --immutable
          echo no dependency installation
`);
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), []);
  });
});

test('guard rejects a directory named like a lockfile', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    rmSync(join(fixtureRoot, 'app/yarn.lock'));
    mkdirSync(join(fixtureRoot, 'app/yarn.lock'));
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), fixtureWorkflow(
      '          node-version: 22\n          cache: yarn\n          cache-dependency-path: app/yarn.lock',
    ));
    assert.match(yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'), /not an existing lockfile/u);
  });
});

test('guard rejects a cache mapping missing one installed project lockfile', () => {
  withWorkflowMutation('ci.yml', (source) => source.replace(
    '            packages/lifecycle-notifications/yarn.lock\n',
    '',
  ), (fixtureWorkflows) => {
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows), [
      'ci.yml job dashboard-e2e: setup-node must cache packages/lifecycle-notifications/yarn.lock',
    ]);
  });
});

test('guard rejects an unrelated existing lockfile in place of the installed project', () => {
  withWorkflowMutation('ci.yml', (source) => source.replace(
    '            packages/lifecycle-notifications/yarn.lock\n',
    '            operator/yarn.lock\n',
  ), (fixtureWorkflows) => {
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows), [
      'ci.yml job dashboard-e2e: setup-node must cache packages/lifecycle-notifications/yarn.lock',
    ]);
  });
});

test('guard derives installs from workflow defaults and yarn --cwd', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    mkdirSync(join(fixtureRoot, 'dependency'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'dependency/yarn.lock'), 'dependency lockfile\n');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
defaults:
  run:
    working-directory: app
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: app/yarn.lock
      - run: yarn --cwd ../dependency install --immutable
`);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /must cache dependency\/yarn\.lock/u,
    );
  });
});

test('guard expands matrix working directories', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    for (const directory of ['packages/one', 'packages/two']) {
      mkdirSync(join(fixtureRoot, directory), { recursive: true });
      writeFileSync(join(fixtureRoot, directory, 'yarn.lock'), `${directory} lockfile\n`);
    }
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        component: [one, two]
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: packages/one/yarn.lock
      - run: yarn install --immutable
        working-directory: packages/\${{ matrix.component }}
`);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /must cache packages\/two\/yarn\.lock/u,
    );
  });
});

test('guard expands shell install loops', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    for (const directory of ['packages/one', 'packages/two']) {
      mkdirSync(join(fixtureRoot, directory), { recursive: true });
      writeFileSync(join(fixtureRoot, directory, 'yarn.lock'), `${directory} lockfile\n`);
    }
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: packages/one/yarn.lock
      - run: |
          for component in one two; do
            (cd "packages/$component" && yarn install --immutable)
          done
`);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /must cache packages\/two\/yarn\.lock/u,
    );
  });
});

test('guard checks Yarn installs under double-quoted job IDs', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), fixtureWorkflow(
      '          node-version: 22',
    ).replace('  verify:', '  "verify":'));
    assert.match(yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'), /cache: yarn/u);
  });
});

test('guard checks Yarn installs under single-quoted job IDs with valid punctuation', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), fixtureWorkflow(
      '          node-version: 22',
    ).replace('  verify:', "  'verify-job_1':"));
    assert.match(yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'), /cache: yarn/u);
  });
});

test('guard checks Yarn installs under anchored job IDs', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), fixtureWorkflow(
      '          node-version: 22',
    ).replace('  verify:', '  verify: &verify_job'));
    assert.match(yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'), /cache: yarn/u);
  });
});

for (const anchor of ['verify.job', 'verify/job']) {
  test(`guard checks Yarn installs under job anchor ${anchor}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), fixtureWorkflow(
        '          node-version: 22',
      ).replace('  verify:', `  verify: &${anchor}`));
      assert.match(yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'), /cache: yarn/u);
    });
  });
}

test('guard rejects a cached setup-node step that Corepack has not yet been enabled for', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: app/yarn.lock
      - run: corepack enable
      - run: yarn install --immutable
        working-directory: app
`);
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: corepack enable must run before the setup-node step that caches Yarn',
    ]);
  });
});

test('guard ignores a Corepack command that only appears in a shell comment', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: |
          # corepack enable
          echo not enabled
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: app/yarn.lock
      - run: yarn install --immutable
        working-directory: app
`);
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: corepack enable must run before the setup-node step that caches Yarn',
    ]);
  });
});

test('guard rejects a workflow whose Corepack step is moved after the cached setup-node step', () => {
  withWorkflowMutation('net-liveness.yml', (source) => source.replace(
    `      - name: Enable Corepack before the Yarn cache lookup
        # setup-node resolves the Yarn cache folder by shelling out to \`yarn\`.
        # Without Corepack that is the runner image's global Yarn 1, which
        # refuses every project pinned to \`packageManager: yarn@4.13.0\`.
        run: corepack enable
`,
    '',
  ), (fixtureWorkflows) => {
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows), [
      'net-liveness.yml job net-liveness: corepack enable must run before the setup-node step that caches Yarn',
    ]);
  });
});

test('coverage counting sees a flow-style step entry the walk cannot', () => {
  const fixtureWorkflows = mkdtempSync(join(tmpdir(), 'jinn-workflow-yarn-cache-flow-'));
  try {
    // `- { uses: ... }` is legal YAML that Actions runs and that the block walk
    // resolves as nothing. Counted only by the block regex, both sides would read
    // zero and the coverage assertion would agree with itself about a blind spot.
    writeFileSync(join(fixtureWorkflows, 'flow.yml'), `name: flow fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - { uses: actions/setup-node@v7, with: { cache: yarn } }
      - run: yarn install --immutable
`);
    assert.deepEqual(setupNodeStepCoverage(fixtureWorkflows), [
      { workflow: 'flow.yml', declared: 1, resolved: 0 },
    ]);
  } finally {
    rmSync(fixtureWorkflows, { recursive: true, force: true });
  }
});

test('guard rejects a cache dependency path that is a symlink rather than a lockfile', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    // `statSync` follows the in-root target and reports a regular file inside the
    // repository, which would satisfy both isFile and realpath containment. Only
    // `lstatSync` refuses a lockfile that is itself a symlink (#4672 / #4569).
    writeFileSync(join(fixtureRoot, 'app/yarn.lock.target'), 'in-root lockfile target\n');
    rmSync(join(fixtureRoot, 'app/yarn.lock'));
    symlinkSync(join(fixtureRoot, 'app/yarn.lock.target'), join(fixtureRoot, 'app/yarn.lock'));
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), fixtureWorkflow(
      '          node-version: 22\n          cache: yarn\n          cache-dependency-path: app/yarn.lock',
    ));
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: cache dependency path is not an existing lockfile: app/yarn.lock',
    ]);
  });
});

// Each of these once resolved to the repository root while the shell was somewhere
// else, which is the silent wrong-lockfile direction #4255(2) says must never happen.
for (const [label, run] of [
  ['a cd on a preceding line', 'cd app\n          yarn install --immutable'],
  ['a cd whose command chain does not install', 'cd app && yarn build\n          yarn install --immutable'],
  ['cd -- with an explicit end of options', 'cd -- app\n          yarn install --immutable'],
  ['pushd on a preceding line', 'pushd app\n          yarn install --immutable'],
]) {
  test(`guard follows the working directory across ${label}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          ${run}
`);
      assert.match(
        yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
        /must cache app\/yarn\.lock/u,
      );
    });
  });
}

// `$GITHUB_WORKSPACE` is the repository root wherever the shell is standing. Joined onto
// the current directory it named `b/yarn.lock` — a wrong lockfile a workflow can declare,
// leaving the real root install uncached. That wrong lockfile is the one declared here,
// so the violation proves both that the install was seen and that it resolved to `.`.
for (const [label, run] of [
  ['cd "$GITHUB_WORKSPACE"', 'cd b\n          cd "$GITHUB_WORKSPACE"\n          yarn install --immutable'],
  ['cd "${GITHUB_WORKSPACE}"', 'cd b\n          cd "${GITHUB_WORKSPACE}"\n          yarn install --immutable'],
  ['cd "${{ github.workspace }}"', 'cd b\n          cd "${{ github.workspace }}"\n          yarn install --immutable'],
  ['yarn --cwd "$GITHUB_WORKSPACE"', 'cd b\n          yarn --cwd "$GITHUB_WORKSPACE" install --immutable'],
  // `cd -` returns to the previous directory; read as a target it named `b/-/yarn.lock`.
  ['cd -', 'cd b\n          cd -\n          yarn install --immutable'],
]) {
  test(`guard resets to the repository root on ${label}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      mkdirSync(join(fixtureRoot, 'b'), { recursive: true });
      writeFileSync(join(fixtureRoot, 'b', 'yarn.lock'), 'nested lockfile\n');
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: b/yarn.lock
      - run: |
          ${run}
`);
      assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
        'fixture.yml job verify: setup-node must cache yarn.lock',
      ]);
    });
  });
}

test('guard restores the working directory a subshell changed', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    // Only `app/yarn.lock` is declared, so the violation names whatever directory the
    // second install lands in — the proof that `)` restored it.
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: app/yarn.lock
      - run: |
          (cd app && yarn install --immutable)
          yarn install --immutable
`);
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: setup-node must cache yarn.lock',
    ]);
  });
});

// In a pipeline, and in a command ended by `&`, the `cd` runs in a subshell: the shell stays
// where it was, so the install on the next line resolves to the directory the shell is in,
// not to `app` (#5019). Only `app/yarn.lock` is declared, so a violation naming
// `yarn.lock` proves the install resolved to the root while the walk was told otherwise.
for (const [label, run] of [
  ['a cd piped into another command', 'cd app | cat\n          yarn install --immutable'],
  ['a cd piped with its stderr', 'cd app |& cat\n          yarn install --immutable'],
  ['a cd at the end of a pipeline', 'echo app | cd app\n          yarn install --immutable'],
  ['a cd after a pipe continued on the next line', 'echo app |\n          cd app\n          yarn install --immutable'],
  ['a pushd piped into another command', 'pushd app | cat\n          yarn install --immutable'],
  ['a backgrounded cd', 'cd app &\n          yarn install --immutable'],
  ['a backgrounded cd with the install on the same line', 'cd app & yarn install --immutable'],
  ['a backgrounded pushd', 'pushd app &\n          yarn install --immutable'],
  ['a backgrounded cd and install', 'cd app && yarn install --immutable &\n          yarn install --immutable'],
  ['a cd in a backgrounded pipeline', 'cd app | cat &\n          yarn install --immutable'],
]) {
  test(`guard keeps the working directory across ${label}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: app/yarn.lock
      - run: |
          ${run}
`);
      const violations = yarnCacheViolations(fixtureWorkflows, fixtureRoot);
      assert.ok(
        violations.includes('fixture.yml job verify: setup-node must cache yarn.lock'),
        `expected the root install to be required, got ${JSON.stringify(violations)}`,
      );
      assert.ok(
        !violations.some((violation) => /could not derive/u.test(violation)),
        `the directory is known here, got ${JSON.stringify(violations)}`,
      );
    });
  });
}

// The same characters spell redirections, which leave the `cd` in the foreground: `&>` and
// `&>>` send both streams to a file, `>&` and `2>&1` duplicate a descriptor, `>|` clobbers.
// None of them is a pipe or a background operator, so the install behind them still lands
// in `app`.
for (const [label, run] of [
  ['&> to a file', 'cd app &> /dev/null\n          yarn install --immutable'],
  ['&>> to a file', 'cd app &>> /dev/null\n          yarn install --immutable'],
  ['&> without a space', 'cd app &>/dev/null\n          yarn install --immutable'],
  ['>& to a file', 'cd app >& /dev/null\n          yarn install --immutable'],
  ['2>&1', 'cd app 2>&1\n          yarn install --immutable'],
  ['>|', 'cd app >| /dev/null\n          yarn install --immutable'],
  ['&> before an and-list', 'cd app &> /dev/null && yarn install --immutable'],
  ['a cd in the foreground of a backgrounded install', 'cd app\n          yarn install --immutable &'],
  ['a backgrounded popd', 'pushd app\n          popd &\n          yarn install --immutable'],
  ['a piped install', 'cd app\n          yarn install --immutable | cat'],
  ['a piped install with its stderr', 'cd app\n          yarn install --immutable |& cat'],
  ['an or-list', 'cd app || exit 1\n          yarn install --immutable'],
]) {
  test(`guard still follows a cd written with ${label}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          ${run}
`);
      assert.match(
        yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
        /must cache app\/yarn\.lock/u,
      );
    });
  });
}

test('guard fails closed when it loses track of the working directory', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          cd "$PROJECT_DIR"
          yarn install --immutable
`);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /could not derive every Yarn install project lockfile/u,
    );
  });
});

for (const [label, run] of [
  ['a semicolon-separated cd', 'cd app; yarn install --immutable'],
  ['pushd', 'pushd app && yarn install --immutable'],
]) {
  test(`guard resolves an install behind ${label}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: ${run}
`);
      const violations = yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n');
      assert.match(violations, /must cache app\/yarn\.lock/u);
      assert.doesNotMatch(violations, /could not derive/u);
    });
  });
}

for (const [label, run] of [
  ['a bare yarn', 'yarn'],
  ['flags before the install verb', 'yarn --immutable install'],
]) {
  test(`guard recognizes ${label} as an install`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: ${run}
        working-directory: app
`);
      assert.match(
        yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
        /must cache app\/yarn\.lock/u,
      );
    });
  });
}

for (const run of [
  'yarn build', 'yarn vitest run src', 'yarn --version', 'yarn -v',
  // An unlisted wrapper is only underivable around an install; around anything else
  // it imposes nothing, as the unwrapped command would.
  'env -u SOME_TOKEN yarn test',
  'some-wrapper yarn --version',
  // `yarn` named without being run. Each of these once imposed a requirement or read
  // as underivable: `command -v` is not a wrapper, and a verb-less `yarn` behind an
  // unlisted command is an argument, not the command.
  'command -v yarn >/dev/null || npm i -g yarn',
  // The same, with the options split: only the word right after `command` was read.
  'command -p -v yarn',
  // Clustered and uppercase option letters are still lookups, not wrappers.
  'command -V yarn',
  'command -pv yarn',
  'which yarn',
  'type yarn',
  'hash yarn',
  'npm install -g yarn',
  'brew install yarn',
  'corepack enable yarn',
  'rm -rf ~/.cache/yarn',
  'echo yarn',
  // A version spec is Yarn (see `isYarn`), and this is the form every workflow here
  // uses to activate it; the verb-less rule above is what keeps it from reading as an
  // install.
  'corepack prepare yarn@4.13.0 --activate',
]) {
  test(`guard does not mistake \`${run}\` for an install`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: ${run}
        working-directory: app
`);
      assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), []);
    });
  });
}

// Inside single quotes a backslash-newline is two literal characters, so this word is
// not `yarn` (compare the double-quoted spelling among the resolved installs below).
test('guard does not mistake a word continued inside single quotes for yarn', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: |
          cd app
          'ya\\
          rn' install --immutable
`);
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), []);
  });
});

// A redirected or argument-carrying install is still an install; missing one imposes
// no cache requirement at all, which is the direction that costs a silent cache miss.
for (const run of [
  'yarn install --immutable > install.log',
  'yarn install --immutable 2>&1 | tee install.log',
  'yarn install >/dev/null',
  'yarn install --immutable # remember to cd back afterwards',
  // The verb-less forms are where a mis-lexed redirection is invisible: the target
  // or the file descriptor becomes the verb and the install stops looking like one.
  'yarn > install.log',
  'yarn 2>&1',
]) {
  test(`guard sees the install in \`${run}\``, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: ${run}
        working-directory: app
`);
      assert.match(
        yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
        /must declare cache: yarn/u,
      );
    });
  });
}

test('guard ignores a Corepack step whose condition is literally false', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - if: \${{ false }}
        run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: app/yarn.lock
      - run: yarn install --immutable
        working-directory: app
`);
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: corepack enable must run before the setup-node step that caches Yarn',
    ]);
  });
});

test('guard reports a glob install loop as underivable rather than naming a glob lockfile', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    mkdirSync(join(fixtureRoot, 'packages/one'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'packages/one/yarn.lock'), 'one lockfile\n');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: packages/one/yarn.lock
      - run: |
          for d in packages/*; do
            (cd "$d" && yarn install --immutable)
          done
`);
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: could not derive every Yarn install project lockfile',
    ]);
  });
});

test('the walk reads a job whose keys are separated by whole-line comments', () => {
  const fixtureWorkflows = mkdtempSync(join(tmpdir(), 'jinn-workflow-yarn-cache-comment-'));
  try {
    // A comment carries no structure, so deriving a child indent from one blinds the
    // walk to the whole job — and a job the walk resolves nothing from is exactly what
    // the coverage assertion cannot distinguish from a compliant one (#4219).
    writeFileSync(join(fixtureWorkflows, 'commented.yml'), `name: comment fixture
jobs:
  verify:
  # what this job is for
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
        # why this version
          cache: yarn
          node-version: 22
      - run: yarn install --immutable
`);
    assert.deepEqual(setupNodeStepCoverage(fixtureWorkflows), [
      { workflow: 'commented.yml', declared: 1, resolved: 1 },
    ]);
    // `cache: yarn` sits behind the comment inside `with:`; reading it proves the
    // comment did not truncate the map either.
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureWorkflows), [
      'commented.yml job verify: setup-node must declare cache-dependency-path',
    ]);
  } finally {
    rmSync(fixtureWorkflows, { recursive: true, force: true });
  }
});

test('coverage counting sees a flow-style entry whose uses key follows a nested map', () => {
  const fixtureWorkflows = mkdtempSync(join(tmpdir(), 'jinn-workflow-yarn-cache-nested-flow-'));
  try {
    writeFileSync(join(fixtureWorkflows, 'nested-flow.yml'), `name: nested flow fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - { with: { cache: yarn }, uses: actions/setup-node@v7 }
      - run: yarn install --immutable
`);
    assert.deepEqual(setupNodeStepCoverage(fixtureWorkflows), [
      { workflow: 'nested-flow.yml', declared: 1, resolved: 0 },
    ]);
  } finally {
    rmSync(fixtureWorkflows, { recursive: true, force: true });
  }
});

test('guard rejects a cache dependency path reached through a symlinked parent', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    // `lstatSync` only refuses a link in the final position; containment above it is
    // string math over the declared path, so a symlinked parent escapes both.
    const outside = mkdtempSync(join(tmpdir(), 'jinn-workflow-yarn-cache-outside-parent-'));
    try {
      writeFileSync(join(outside, 'yarn.lock'), 'outside lockfile\n');
      rmSync(join(fixtureRoot, 'app'), { recursive: true, force: true });
      symlinkSync(outside, join(fixtureRoot, 'app'));
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), fixtureWorkflow(
        '          node-version: 22\n          cache: yarn\n          cache-dependency-path: app/yarn.lock',
      ));
      assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
        'fixture.yml job verify: cache dependency path is not an existing lockfile: app/yarn.lock',
      ]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('the shell walk stays linear on an adversarial run block', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    // The flag-alternation regex this walk replaced backtracked exponentially here:
    // ~47s at 26 repetitions, and the structure lane that runs this guard on every
    // pull request carries no job timeout.
    const hostile = `yarn${' --cwd=a'.repeat(64)} X`;
    const nested = `${'('.repeat(2048)}yarn install --immutable${')'.repeat(2048)}`;
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: app/yarn.lock
      - run: |
          ${hostile}
          ${nested}
        working-directory: app
`);
    const startedAt = process.hrtime.bigint();
    yarnCacheViolations(fixtureWorkflows, fixtureRoot);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.ok(elapsedMs < 5000, `walk took ${elapsedMs.toFixed(0)}ms`);
  });
});

test('guard does not read a shell comment as a second command', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    // Without comment stripping the `;` inside the comment ends a command and
    // `yarn install` after it reads as a real install that nothing performs.
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: |
          yarn build # later: cd app; yarn install
        working-directory: app
`);
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), []);
  });
});

// Every entry below once resolved to the repository root while the shell was elsewhere,
// or hid the install entirely. Both are the silent directions this guard must not take.
for (const [label, run] of [
  ['a one-line for loop', 'for d in app; do cd $d; yarn install --immutable; done'],
  ['a brace group', '{ cd app; yarn install --immutable; }'],
  ['an environment assignment prefix', 'cd app\n          NODE_ENV=production yarn install --immutable'],
  ['a command prefix', 'cd app\n          env yarn install --immutable'],
  // Each prefix here takes an argument of its own; that argument once became the
  // command name and the install behind it imposed nothing.
  ['a timeout prefix', 'cd app\n          timeout 300 yarn install --immutable'],
  ['a sudo prefix with an option', 'cd app\n          sudo -E yarn install --immutable'],
  ['a nice prefix with a level', 'cd app\n          nice -n 10 yarn install --immutable'],
  ['a yarn invoked by path', 'cd app\n          ./node_modules/.bin/yarn install --immutable'],
  ['a corepack prefix', 'cd app\n          corepack yarn install --immutable'],
  ['an xvfb-run prefix', 'cd app\n          xvfb-run -a yarn install --immutable'],
  // `builtin` in front of the `cd`: unlisted, it became the command name and the `cd`
  // behind it never moved the walk, which then named the root lockfile.
  ['a builtin prefix', 'builtin cd app; yarn install --immutable'],
  // POSIX `command` as a wrapper, not a lookup. Returning from every `command`
  // (not only `-v`/`-V`) hid these installs and left the suite green (#4648).
  ['a command wrapper', 'cd app\n          command yarn install --immutable'],
  ['a command -p wrapper', 'cd app\n          command -p yarn install --immutable'],
  // A version spec is still Yarn. Read as some other command, the install was invisible.
  ['a versioned corepack yarn', 'cd app\n          corepack yarn@4 install --immutable'],
  ['a versioned npx yarn', 'cd app\n          npx yarn@1 install --immutable'],
  ['a verb-less versioned yarn', 'cd app\n          corepack yarn@4.13.0'],
  ['a cd with a -P option', 'cd -P app; yarn install --immutable'],
  // A backslash-newline inside a word is a continuation, not part of the word: read
  // as `yarn\n`, the command was not `yarn` and the install was invisible.
  ['a continued yarn word', 'cd app\n          "yarn"\\\n            install --immutable'],
  // Inside double quotes too: `"ya\<newline>rn"` is `yarn`, not a word with a newline.
  ['a yarn word continued inside double quotes', 'cd app\n          "ya\\\n          rn" install --immutable'],
]) {
  test(`guard resolves an install behind ${label}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          ${run}
`);
      assert.match(
        yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
        /must cache app\/yarn\.lock/u,
      );
    });
  });
}

for (const [label, run] of [
  ['a conditional directory change', 'cd app\n          if [ -d other ]; then cd ../other; fi\n          yarn install --immutable'],
  ['a while loop', 'ls | while read d; do cd $d; yarn install --immutable; done'],
  // A literal `cd`, so the loop fails closed on the keyword itself and not on a loop
  // variable the walk cannot expand.
  ['a while loop with a literal cd', 'ls | while read d; do cd app; yarn install --immutable; done'],
  // An absolute target is not under the walk's directory: joined, it named `app/abs/yarn.lock`.
  ['an absolute directory change', 'cd app\n          cd /abs\n          yarn install --immutable'],
  // Each of these once named a literal path no checkout can contain — `$/yarn.lock`,
  // `app*/yarn.lock` — while silently dropping the requirement on the directory the
  // install really runs in. A confident wrong answer is the one direction #4255 rules
  // out, so a target only the runner can resolve has to read as underivable.
  ['a command substitution', 'cd $(echo app)\n          yarn install --immutable'],
  ['a backtick substitution', 'cd `echo app`\n          yarn install --immutable'],
  ['a quoted command substitution', 'cd "$(dirname app/pkg)"\n          yarn install --immutable'],
  ['a globbed directory', 'cd app*\n          yarn install --immutable'],
  ['a brace expansion', 'cd {app}\n          yarn install --immutable'],
  // A wrapper `commandPrefixes` does not list. The install behind it was invisible —
  // no requirement at all — which is the silent direction; underivable is the loud one.
  ['an unlisted command wrapper', 'cd app\n          some-wrapper yarn install --immutable'],
  ['a wrapper of a yarn invoked by path', 'cd app\n          some-wrapper ./node_modules/.bin/yarn install'],
  ['a wrapper of a versioned yarn', 'cd app\n          some-wrapper yarn@4 install'],
  // `echo yarn install` names an install without running it; underivable is the
  // recorded safe-direction limit next to `commandPrefixes`.
  ['echo of an install', 'echo yarn install --immutable'],
  // A prefix whose argument is not option-shaped leaves that argument as the command
  // name (`runner` here), so the install is underivable rather than silently dropped.
  ['a sudo prefix with a non-option argument', 'sudo -u runner -E yarn install --immutable'],
  // A verb-less `yarn` behind a wrapper is an install only when `--cwd` says so.
  ['a wrapper of a verb-less yarn with --cwd', 'some-wrapper yarn --cwd app'],
  // A loop value the walk cannot expand made only that sibling vanish: `a/yarn.lock`
  // was named, the substituted directory silently dropped.
  ['a loop value the walk cannot expand', 'for d in a `x`; do (cd $d && yarn install --immutable); done'],
]) {
  test(`guard fails closed on ${label}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          ${run}
`);
      assert.match(
        yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
        /could not derive every Yarn install project lockfile/u,
      );
    });
  });
}

// A heredoc terminator sits at the `run:` block's own indentation, never at column 0,
// so a scan anchored to column 0 never found one and the tokenizer dropped everything
// after the first `<<` — hiding every later install instead of skipping a body. The
// fixtures below declare the WRONG lockfile on purpose: a guard that reads the block
// correctly names the right one, while a guard blind past the heredoc returns nothing.
test('guard does not honor a directory change that only appears in a heredoc', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: app/yarn.lock
      - run: |
          cat <<'EOF' > setup.sh
          cd app
          EOF
          yarn install --immutable
`);
    // The `cd` is written to a file, not executed, so the install runs at the root —
    // and the guard has to see that install to say so.
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: setup-node must cache yarn.lock',
    ]);
  });
});

test('guard reads the commands after a heredoc body', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          cat > run.sh <<'SH'
          echo hello
          SH
          cd app
          yarn install --immutable
`);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /must cache app\/yarn\.lock/u,
    );
  });
});

// `<<\EOF` and `<<E\OF` both open a heredoc whose terminator is `EOF`. The install
// after the body is the proof the delimiter was read as the shell reads it: a scan that
// kept the backslash never matched the terminator and ran the body to the end of the
// block, imposing no requirement at all.
for (const [label, opener] of [
  ['a backslash-quoted heredoc delimiter', String.raw`<<\EOF`],
  ['a heredoc delimiter with an interior backslash', String.raw`<<E\OF`],
]) {
  test(`guard reads the commands after ${label}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          cat ${opener}
          hello
          EOF
          cd app && yarn install
`);
      assert.match(
        yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
        /must cache app\/yarn\.lock/u,
      );
    });
  });
}

// The delimiter is `EOF` in both spellings. Recorded with the newline inside it, no
// line ever matched, the body ran to the end of the block and the install after it was
// invisible. The unquoted form is also in `guard sees`; the double-quoted form needs
// `quotedContent` so the continuation is stripped inside the quotes.
for (const [label, opener] of [
  ['unquoted', 'cat <<EO\\\n          F'],
  ['inside double quotes', 'cat <<"EO\\\n          F"'],
]) {
  test(`guard reads a heredoc delimiter continued across a backslash-newline ${label}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: app/yarn.lock
      - run: |
          ${opener}
          cd app
          EOF
          yarn install --immutable
`);
      assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
        'fixture.yml job verify: setup-node must cache yarn.lock',
      ]);
    });
  });
}

// What protects this is the empty-delimiter guard, not a branch of its own: the third
// `<` stops the delimiter scan, so nothing is queued and the redirection branch consumes
// the operand. Pinned because the behavior is what matters, and it regressed once.
test('guard reads a here-string as a redirection rather than a heredoc', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          read first <<< "one two"
          cd app
          yarn install --immutable
`);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /must cache app\/yarn\.lock/u,
    );
  });
});

// Both shapes are shell syntax errors, so the workflow they appear in fails on the
// runner either way. They are pinned because the fix for the heredoc scan reached the
// same code, and the wrong direction here is silence: one stray character hiding every
// install after it imposes no cache requirement at all.
test('guard steps over a quoted redirection target whole', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          echo hi > "my file.txt"
          cd app
          yarn install --immutable
`);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /must cache app\/yarn\.lock/u,
    );
  });
});

test('guard keeps reading past a redirection whose target quote is never closed', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          echo x > "unclosed
          cd app
          yarn install --immutable
`);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /must cache app\/yarn\.lock/u,
    );
  });
});

test('guard keeps reading past a heredoc opener with no delimiter', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          cat << > f
          cd app
          yarn install --immutable
`);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /must cache app\/yarn\.lock/u,
    );
  });
});

test('guard ends a heredoc only at an unindented terminator', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          cat <<E > f
            E
          cd nowhere
          E
          cd app
          yarn install --immutable
`);
    // Trimming every candidate terminator ended the body at the indented `E`, ran the
    // `cd nowhere` inside it as a command, and required `nowhere/app/yarn.lock`.
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /must cache app\/yarn\.lock/u,
    );
  });
});

test('guard treats a leading tab as script content, never as indentation', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    // YAML indentation cannot contain a tab, so every tab below is part of the script.
    // Counting them toward the common indent stripped them, turning the `\tE` into a
    // terminator: the guard ran `cd nowhere` and required `nowhere/app/yarn.lock` for an
    // install bash never reaches, because to bash the heredoc never ends.
    //
    // The declared path is deliberately the one the root install would NOT satisfy. With
    // `yarn.lock` declared, an empty result would also be produced by a guard that saw
    // the install and placed it at the root — the assertion would pass for a reason
    // narrower than its name, which is the trap this file has fallen into twice.
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: app/yarn.lock
      - run: |
          \tcat <<E > f
          \tbody
          \tE
          \tcd nowhere
          \tE
          \tcd app
          \tyarn install --immutable
`);
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), []);
  });
});

test('guard refuses a tab-indented terminator for a plain heredoc', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    // Only `<<-` may indent its terminator. Accepting one here would end the body early
    // and run `cd nowhere` as a command.
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          cat <<E > f
          body
          \tE
          cd nowhere
          E
          cd app
          yarn install --immutable
`);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /must cache app\/yarn\.lock/u,
    );
  });
});

test('guard honors the tab-stripping form of a heredoc terminator', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          cat <<-E > f
          body
          \tE
          cd app
          yarn install --immutable
`);
    assert.match(
      yarnCacheViolations(fixtureWorkflows, fixtureRoot).join('\n'),
      /must cache app\/yarn\.lock/u,
    );
  });
});

test('a one-line run scalar of redirections stays linear', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    // Recomputing the line bound per `wordEnd` call rescanned the remainder of the block
    // at every redirection: 339ms here against 16ms for a monotone cursor.
    const redirections = Array.from({ length: 100000 }, () => '> a').join(' ');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: yarn install --immutable ; ${redirections}
`);
    const startedAt = process.hrtime.bigint();
    yarnCacheViolations(fixtureWorkflows, fixtureRoot);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.ok(elapsedMs < 150, `walk took ${elapsedMs.toFixed(0)}ms`);
  });
});

test('a one-line run scalar of quoted redirection targets stays linear', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    // The sibling test above bounds the eager line lookup; this one bounds the cursor
    // behind it. Resolving the line afresh at each quote is quadratic on one long line —
    // 579ms here against 20ms — because every lookup rescans the rest of the scalar.
    const redirections = Array.from({ length: 100000 }, () => '> "a"').join(' ');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: yarn install --immutable ; ${redirections}
`);
    const startedAt = process.hrtime.bigint();
    yarnCacheViolations(fixtureWorkflows, fixtureRoot);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.ok(elapsedMs < 150, `walk took ${elapsedMs.toFixed(0)}ms`);
  });
});

test('a run block of heredoc openers stays linear', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    // Openers accumulate until the line ends, and draining that queue with `shift()`
    // is a memmove apiece: measured 2314ms here against 22ms for a cursor. Same
    // no-timeout fork-reachable lane as the candidate-set bound above.
    const openers = `          ${Array.from({ length: 100000 }, () => 'x <<X').join(' ')}`;
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
${openers}
          yarn install --immutable
`);
    const startedAt = process.hrtime.bigint();
    yarnCacheViolations(fixtureWorkflows, fixtureRoot);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.ok(elapsedMs < 1000, `walk took ${elapsedMs.toFixed(0)}ms`);
  });
});

test('a trailing whitespace run does not make scalar reading quadratic', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    // `/\s+#.*$/` restarted its whitespace scan at every offset, so one line of
    // trailing spaces cost quadratic time — 300k spaces measured at 38s.
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: yarn install --immutable${' '.repeat(300000)}
`);
    const startedAt = process.hrtime.bigint();
    yarnCacheViolations(fixtureWorkflows, fixtureRoot);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.ok(elapsedMs < 5000, `scalar reading took ${elapsedMs.toFixed(0)}ms`);
  });
});

test('a long run of blank lines does not make loop discovery quadratic (#4414)', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    // `(?:^|\n)\s*for` let the `\s*` after each newline run across every following
    // newline, so the scan restarted at each blank line and read the rest of the block
    // again. Measured through this same entry point before the fix: 39 KB of input took
    // 770 ms and 157 KB took 12 s, growing four times per doubling. This block is 120 KB.
    const blank = '\n'.repeat(120000);
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          yarn install --immutable
${blank}
`);
    const startedAt = process.hrtime.bigint();
    const violations = yarnCacheViolations(fixtureWorkflows, fixtureRoot);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.ok(elapsedMs < 1000, `walk took ${elapsedMs.toFixed(0)}ms`);
    assert.deepEqual(violations, []);
  });
});

test('a long run of pushd lines does not make list scoping quadratic (#5019)', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    // The walk remembers the directory state at the start of every list so that a list ended
    // by `&` can be undone. Copying the `pushd` stack there cost one pass per line: 80,000
    // lines took 2.4 s and each doubling quadrupled it. The stack is a linked list now, and
    // this block of 120,000 lines (about 1 MB) takes a fraction of a second.
    const pushes = Array.from({ length: 120000 }, () => '          pushd .').join('\n');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
${pushes}
          yarn install --immutable
`);
    const startedAt = process.hrtime.bigint();
    const violations = yarnCacheViolations(fixtureWorkflows, fixtureRoot);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.ok(elapsedMs < 1500, `walk took ${elapsedMs.toFixed(0)}ms`);
    assert.deepEqual(violations, []);
  });
});

// The loop-header pattern as it stood before #4414 narrowed its leading `\s*`. Kept here
// as the reference the narrowed pattern is compared against, not as a second copy to keep
// in step: it exists so that "behavior-preserving" is a checked claim.
const legacyLoopHeaderPattern = /(?:^|\n)\s*for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;\n]+);\s*do/gu;

test('the narrowed loop-header pattern matches exactly what the original matched (#4414)', () => {
  // Every string of up to five of these pieces. They cover the shapes the narrowing could
  // plausibly change: blank lines before the keyword, indentation by space, tab and
  // carriage return, a `do` on the same line or on the next, a missing `;`, and a keyword
  // that is not the first word on its line.
  const pieces = [
    '\n', ' ', '\t', '\r', 'for ', 'for a in x;', 'a in x;', 'do', ' do',
  ];
  const capturesOf = (pattern, text) => [...text.matchAll(pattern)].map((m) => [m[1], m[2]]);
  let compared = 0;
  let withMatches = 0;
  const visit = (prefix, remaining) => {
    const expected = capturesOf(legacyLoopHeaderPattern, prefix);
    const actual = capturesOf(loopHeaderPattern, prefix);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      assert.deepEqual(actual, expected, `diverged on ${JSON.stringify(prefix)}`);
    }
    compared += 1;
    if (expected.length > 0) withMatches += 1;
    if (remaining === 0) return;
    for (const piece of pieces) visit(prefix + piece, remaining - 1);
  };
  visit('', 5);
  assert.ok(compared > 60000, `only ${compared} strings compared`);
  assert.ok(withMatches > 5000, `only ${withMatches} strings contained a loop header`);

  // The shapes a real workflow uses, spelled out so a reader can see each one is covered.
  for (const run of [
    'for d in a b; do cd $d; done',
    '\n\n\n    for d in a b; do cd $d; done',
    'yarn install\n\n\t\r  for d in a b; do cd $d; done',
    // The `;\s*do` tail crosses a newline: the loop body starts on the next line.
    'for d in a b;\ndo\n  cd $d\ndone',
    'for d in a b;\n\n   do cd $d; done',
    'for d in a b; do cd $d; done\n\nfor e in c d; do cd $e; done',
    'echo for d in a b; do x; done',
  ]) {
    assert.deepEqual(
      capturesOf(loopHeaderPattern, run),
      capturesOf(legacyLoopHeaderPattern, run),
      JSON.stringify(run),
    );
  }
  assert.deepEqual(
    [...shellLoopValues('for d in a b;\ndo\n  cd $d\ndone')],
    [['d', ['a', 'b']]],
  );
});

test('the lane that runs this guard declares a job timeout (#4414)', () => {
  // The guard parses every workflow on every pull request, including from a fork, in the
  // `gitlinks` job. Without a bound a hostile `run:` scalar could hold a runner until
  // GitHub's 360-minute ceiling, so this is what caps every superlinear read at once.
  const source = readFileSync(join(workflowsDir, 'repository-structure.yml'), 'utf8');
  const job = jobRanges(source).find(({ name }) => name === 'gitlinks');
  assert.ok(job, 'repository-structure.yml has no gitlinks job');
  assert.ok(
    job.lines.some((line) => /^ {4}timeout-minutes:\s*[1-9][0-9]*\s*(?:#.*)?$/u.test(line)),
    'the gitlinks job must declare timeout-minutes',
  );
  const guard = job.lines.join('\n');
  assert.match(guard, /node --test \.github\/scripts\/workflow-yarn-cache\.test\.mjs/u);
});

// Every job in Repository structure runs on every pull request, including one from a fork, and
// a step that hangs holds its runner until GitHub's 360-minute ceiling. `identifier-origin` and
// `evidence-architecture` were the two jobs that declared no bound (#5019).
function jobsWithoutTimeout(source) {
  return jobRanges(source)
    .filter(({ lines }) => !lines.some((line) => /^ {4}timeout-minutes:\s*[1-9][0-9]*\s*(?:#.*)?$/u.test(line)))
    .map(({ name }) => name);
}

test('every job in repository-structure.yml declares timeout-minutes (#5019)', () => {
  const source = readFileSync(join(workflowsDir, 'repository-structure.yml'), 'utf8');
  const names = jobRanges(source).map(({ name }) => name);
  for (const expected of ['changes', 'gitlinks', 'identifier-origin', 'evidence-architecture', 'repo-structure-gate']) {
    assert.ok(names.includes(expected), `repository-structure.yml has no ${expected} job; the scan is not reading it`);
  }
  assert.deepEqual(jobsWithoutTimeout(source), []);
});

test('the job timeout scan names a job whose timeout was removed', () => {
  const workflow = (jobTimeout) => [
    'jobs:',
    '  bounded:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 5',
    '    steps:',
    '      - run: true',
    '  other:',
    '    runs-on: ubuntu-latest',
    ...jobTimeout,
    '    steps:',
    '      - run: true',
    // A bound on one step leaves the job unbounded.
    '        timeout-minutes: 5',
    '',
  ].join('\n');
  assert.deepEqual(jobsWithoutTimeout(workflow(['    timeout-minutes: 10'])), []);
  assert.deepEqual(jobsWithoutTimeout(workflow([])), ['other']);
});

test('the directory walk stays bounded when every command multiplies the candidates', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    // Each `cd $d` multiplied the candidate set by the loop width. Sixteen of them
    // exhausted the heap, in a lane that runs on fork pull requests with no timeout.
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    const explosive = Array.from({ length: 24 }, () => 'cd $d').join('\n          ');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          for d in a b c; do
          ${explosive}
          yarn install --immutable
          done
`);
    const startedAt = process.hrtime.bigint();
    const violations = yarnCacheViolations(fixtureWorkflows, fixtureRoot);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.ok(elapsedMs < 5000, `walk took ${elapsedMs.toFixed(0)}ms`);
    assert.deepEqual(violations, [
      'fixture.yml job verify: could not derive every Yarn install project lockfile',
    ]);
  });
});

// The cap used to apply only after each expansion level was fully built, so K nested
// loops of N values cost N^K work before returning nothing: a 1.4 KB block ran for
// seconds and a 5 KB one for hours. Both shapes below are far past the cap and must
// stop at it, in time linear in the block.
for (const [label, width, depth, budgetMs] of [
  ['four nested loops of eighty values', 80, 4, 100],
  ['five nested loops of one hundred and fifty values', 150, 5, 1000],
]) {
  test(`the directory walk stops at the cap across ${label}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
      const values = Array.from({ length: width }, (_, index) => `v${index}`).join(' ');
      const variables = ['a', 'b', 'c', 'd', 'e'].slice(0, depth);
      const body = [
        ...variables.map((variable) => `for ${variable} in ${values}; do`),
        `cd ${variables.map((variable) => `$${variable}`).join('')} && yarn install --immutable`,
        ...variables.map(() => 'done'),
      ].join('\n          ');
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          ${body}
`);
      const startedAt = process.hrtime.bigint();
      const violations = yarnCacheViolations(fixtureWorkflows, fixtureRoot);
      const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      assert.ok(elapsedMs < budgetMs, `walk took ${elapsedMs.toFixed(0)}ms`);
      assert.deepEqual(violations, [
        'fixture.yml job verify: could not derive every Yarn install project lockfile',
      ]);
    });
  });
}

test('the matrix expansion stops at the cap across nested matrix variables', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    const values = Array.from({ length: 80 }, (_, index) => `v${index}`).join(', ');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        a: [${values}]
        b: [${values}]
        c: [${values}]
        d: [${values}]
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: yarn install --immutable
        working-directory: \${{ matrix.a }}\${{ matrix.b }}\${{ matrix.c }}\${{ matrix.d }}
`);
    const startedAt = process.hrtime.bigint();
    const violations = yarnCacheViolations(fixtureWorkflows, fixtureRoot);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.ok(elapsedMs < 100, `walk took ${elapsedMs.toFixed(0)}ms`);
    assert.deepEqual(violations, [
      'fixture.yml job verify: could not derive every Yarn install project lockfile',
    ]);
  });
});

test('a runaway shell expansion reports rather than exhausting the stack', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          for d in a; do
          cd ${'$d'.repeat(20000)}
          yarn install --immutable
          done
`);
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: could not derive every Yarn install project lockfile',
    ]);
  });
});

test('guard fails closed on a directory the walk cannot expand itself', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          cd ~/app
          yarn install --immutable
`);
    // Tilde expansion belongs to the shell; naming `~/yarn.lock` would be nonsense.
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: could not derive every Yarn install project lockfile',
    ]);
  });
});

test('guard does not carry a loop body directory past the loop', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          for d in a b; do cd $d; done
          yarn install --immutable
`);
    // The shell ends in whichever directory the last iteration reached; claiming both
    // would be a confident wrong answer.
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: could not derive every Yarn install project lockfile',
    ]);
  });
});

test('guard fails closed when one install names more projects than it will enumerate', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    // Two sets that are each individually within the bound, crossed into one that is not.
    const outer = Array.from({ length: 10 }, (unused, index) => `o${index}`).join(' ');
    const inner = Array.from({ length: 10 }, (unused, index) => `i${index}`).join(' ');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          for d in ${outer}; do
          for e in ${inner}; do
          cd $d
          yarn --cwd $e install --immutable
          done
          done
`);
    // Naming 128 required lockfiles is not a verdict anyone can act on, and the set is
    // attacker-controlled; the bound turns it into one actionable line.
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: could not derive every Yarn install project lockfile',
    ]);
  });
});

test('guard fails closed on a --cwd with no value', () => {
  withFixture(({ fixtureRoot, fixtureWorkflows }) => {
    writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
    writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: yarn.lock
      - run: |
          yarn install --immutable --cwd
`);
    // The target is missing, not absent: resolving it to the root would be a guess.
    assert.deepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), [
      'fixture.yml job verify: could not derive every Yarn install project lockfile',
    ]);
  });
});

// Each fixture declares a lockfile the install does not use, so a clean result would
// mean the install was never seen — the silent direction these shapes used to take.
for (const [label, script, declared = 'other/yarn.lock'] of [
  ['an install consumed by a leading if', 'if ! yarn install --immutable; then echo drift; exit 1; fi'],
  ['an install consumed by a leading while', 'while yarn install --immutable; do sleep 1; done'],
  ['a corepack-versioned Yarn spec', 'corepack yarn@4 install --immutable'],
  ['an npx-versioned Yarn spec', 'npx yarn@1 install'],
  ['a backslash-newline inside a word', 'ya\\\n          rn install --immutable'],
  ['an npx -p versioned Yarn spec before the command', 'npx -p yarn@4 yarn install --immutable'],
  ['an npx --package versioned Yarn spec before the command', 'npx --package yarn@4 yarn install --immutable'],
  ['a popd inside a keyword branch', 'pushd other\n          if [ -n "$X" ]; then popd; fi\n          yarn install --immutable', 'yarn.lock'],
  ['a cd - inside a keyword branch', 'cd other\n          if [ -n "$X" ]; then cd -; fi\n          yarn install --immutable', 'yarn.lock'],
  // Same-line `then popd` / `then cd -` is handled above. A keyword on its own
  // line still left `previous` and the pushd stack as known directories, so
  // a later `popd` / `cd -` restored the root lockfile (#4612).
  ['a popd on its own line inside a keyword block', 'pushd other\n          if [ -n "$X" ]; then\n            popd\n          fi\n          yarn install --immutable', 'yarn.lock'],
  ['a cd - after a keyword block whose body changed directory', 'cd other\n          if [ -n "$X" ]; then\n            cd app\n          fi\n          cd -\n          yarn install --immutable', 'yarn.lock'],
  ['a backslash-newline inside a heredoc delimiter', 'cat <<E\\\n          OF\n          body\n          EOF\n          yarn install --immutable'],
]) {
  // The keyword-branch fixtures declare the root lockfile: the install may run from
  // `other/`, so accepting the root one alone is the wrong answer they pin.
  test(`guard sees ${label}`, () => {
    withFixture(({ fixtureRoot, fixtureWorkflows }) => {
      writeFileSync(join(fixtureRoot, 'yarn.lock'), 'root lockfile\n');
      mkdirSync(join(fixtureRoot, 'other'));
      writeFileSync(join(fixtureRoot, 'other', 'yarn.lock'), 'other lockfile\n');
      writeFileSync(join(fixtureWorkflows, 'fixture.yml'), `name: cache fixture
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: corepack enable
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: yarn
          cache-dependency-path: ${declared}
      - run: |
          ${script}
`);
      assert.notDeepEqual(yarnCacheViolations(fixtureWorkflows, fixtureRoot), []);
    });
  });
}
