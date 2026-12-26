#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { parse as parseYaml } from "yaml";

// ci.yml names many test files under src/ one by one, so a file that nobody
// adds there never runs, and nothing says so. This check resolves every `run:`
// step of ci.yml, through npm scripts and globs, to the src test files it
// runs, and fails when a test file runs in no job.
//
// The files that already ran nowhere when the check was added are in
// scripts/server-tests-not-in-ci.json. That list may only get shorter.
//
// Only a command that certainly runs, and whose failure certainly fails the
// job, counts. A command that may run src tests in a shape this script does not
// understand is an error: teach the script the shape, or write a plainer step.

export const WORKFLOW = ".github/workflows/ci.yml";
export const LIST = "scripts/server-tests-not-in-ci.json";

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SKIPPED_FOLDERS = new Set(["node_modules", "dist"]);

// The one job condition that is true for every pull request, push and merge
// group. It is false only for the manual evaluation run.
const ALWAYS_TRUE_JOB_CONDITION = "inputs.purpose != 'room-ack-evaluation'";

// Flags that do not change which tests run. Any other flag of `node --test`
// (--test-only, --test-name-pattern, --test-shard, ...) is an error.
const NODE_TEST_FLAGS = /^(?:--test|--experimental-test-module-mocks|--test-force-exit|--(?:import|conditions|test-concurrency|test-timeout|test-reporter)=.+)$/;

const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "fi", "case", "esac", "for", "while", "until", "select", "do", "done", "function", "{", "}", "!", "time"]);
// After one of these, the commands below may not run, may be other commands, or
// may fail unseen.
const SHELL_STATE_COMMANDS = new Set(["exit", "exec", "return", "trap", "alias", "eval", "source", "."]);
const OPERATORS = ["<<<", ";;", "&&", "||", "<<", ">>", ">&", "<&", "&>", "\n", ";", "&", "|", "(", ")", "<", ">"];
const REDIRECTS = new Set(["<<<", ">>", ">&", "<&", "&>", "<", ">"]);

const SRC_TEST_MENTION = /(?:^|[\s'"`=(:,])(?:\.\/)?src\/[^\s'"`]*(?:__tests__|tests\/|\.(?:test|spec)\.)/;
const TEST_RUNNER_MENTION = /(?:^|[\s'"`=(/])(?:--test(?![\w-])|vitest(?![\w-])|jest(?![\w-])|mocha(?![\w-])|playwright test(?![\w-]))/;
const INDIRECT_NPM_MENTION = /(?:^|[\s'"`=(/])(?:npm|yarn|pnpm|bun)\s(?:[^;&|\n]*\s)?(?:run|run-script|test|t)(?![\w-])/;

// Reads the end of a $(...) or ${...} that starts at `start` (the bracket).
function endOfExpansion(script, start) {
  const open = script[start];
  const close = open === "(" ? ")" : "}";
  let depth = 0;
  for (let index = start; index < script.length; index += 1) {
    const character = script[index];
    if (character === "\\") {
      index += 1;
    } else if (character === "'" && open === "(") {
      index = script.indexOf("'", index + 1);
      if (index === -1) break;
    } else if (character === open) {
      depth += 1;
    } else if (character === close) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  throw new Error("a shell expansion does not end");
}

// Splits a shell script into operators and words. A word that holds a variable
// or a command substitution is `dynamic`: its value is not known here.
export function tokenizeShell(script) {
  const tokens = [];
  let word = null;
  const add = (text, dynamic = false) => {
    word ??= { text: "", dynamic: false };
    word.text += text;
    word.dynamic ||= dynamic;
  };
  const endWord = () => {
    if (word) tokens.push(word);
    word = null;
  };
  const expansion = (index) => {
    if (script[index] === "`") {
      const end = script.indexOf("`", index + 1);
      if (end === -1) throw new Error("a backquote does not end");
      add(script.slice(index, end + 1), true);
      return end + 1;
    }
    const next = script[index + 1] ?? "";
    if (next === "(" || next === "{") {
      const end = endOfExpansion(script, index + 1);
      add(script.slice(index, end), true);
      return end;
    }
    add("$", /[\w@*#?!$'"-]/.test(next));
    return index + 1;
  };

  let index = 0;
  while (index < script.length) {
    const character = script[index];
    if (character === "\\") {
      if (script[index + 1] !== "\n") add(script[index + 1] ?? "");
      index += 2;
    } else if (character === "'") {
      const end = script.indexOf("'", index + 1);
      if (end === -1) throw new Error("a single quote does not end");
      add(script.slice(index + 1, end));
      index = end + 1;
    } else if (character === '"') {
      add("");
      index += 1;
      while (script[index] !== '"') {
        if (index >= script.length) throw new Error("a double quote does not end");
        if (script[index] === "\\") {
          if (script[index + 1] !== "\n") add(script.slice(index, index + 2).replace(/^\\(?=["\\$`])/, ""));
          index += 2;
        } else if (script[index] === "$" || script[index] === "`") {
          index = expansion(index);
        } else {
          add(script[index]);
          index += 1;
        }
      }
      index += 1;
    } else if (character === "$" || character === "`") {
      index = expansion(index);
    } else if (character === " " || character === "\t" || character === "\r") {
      endWord();
      index += 1;
    } else if (character === "#" && !word) {
      const end = script.indexOf("\n", index);
      index = end === -1 ? script.length : end;
    } else {
      const operator = OPERATORS.find((candidate) => script.startsWith(candidate, index));
      if (!operator) {
        add(character);
        index += 1;
        continue;
      }
      if (operator === "<<") throw new Error("it uses a here-document");
      endWord();
      tokens.push({ operator });
      index += operator.length;
    }
  }
  endWord();
  return tokens;
}

// Turns a script into its simple commands. `certain` says that the command
// always runs when the script is reached and that its failure fails the script.
// `stopsOnError` is bash -e, which GitHub uses for steps; npm scripts have none.
export function shellCommands(script, { stopsOnError }) {
  const lists = [];
  let list = { commands: [], operators: [], reset: false };
  let words = [];
  let controlFlow = false;
  let dropNext = false;
  const endCommand = () => {
    while (words.length > 0 && !words[0].dynamic && SHELL_KEYWORDS.has(words[0].text)) {
      controlFlow = true;
      words.shift();
    }
    if (words.length > 0) list.commands.push(words);
    words = [];
  };
  const endList = (reset = false) => {
    endCommand();
    if (list.commands.length > 0 || reset) lists.push({ ...list, reset });
    list = { commands: [], operators: [], reset: false };
  };

  for (const token of tokenizeShell(script)) {
    if (!token.operator) {
      if (dropNext) dropNext = false;
      else words.push(token);
      continue;
    }
    const { operator } = token;
    dropNext = false;
    if (REDIRECTS.has(operator)) {
      if (/^\d$/.test(words.at(-1)?.text ?? "")) words.pop();
      dropNext = true;
    } else if (operator === "&&" || operator === "||" || operator === "|") {
      endCommand();
      list.operators.push(operator);
    } else if (operator === "\n" && words.length === 0 && list.operators.length > 0 && list.operators.length === list.commands.length) {
      // A list goes on after a line that ends with an operator.
    } else {
      if (operator !== "\n" && operator !== ";") controlFlow = true;
      endList(operator === ";;");
    }
  }
  endList();

  let stateChanged = false;
  return lists.flatMap(({ commands, operators, reset }, listIndex) => {
    const last = listIndex === lists.length - 1;
    const plain = operators.every((operator) => operator === "&&")
      && (last || (stopsOnError && operators.length === 0));
    const result = commands.map((command) => {
      const certain = plain && !controlFlow && !stateChanged;
      const name = command[0].text;
      if (SHELL_STATE_COMMANDS.has(name) || (name === "set" && command.some(({ text }) => text.startsWith("+")))) {
        stateChanged = true;
      }
      return { words: command, certain };
    });
    // A `;;` ends a case branch, and with it that branch's `cd`.
    return reset ? [...result, { reset: true }] : result;
  });
}

function show(words) {
  return words.map(({ text }) => text).join(" ");
}

class Resolver {
  constructor(root) {
    this.root = root;
    this.runs = [];
  }

  resolveDirectory(cwd, word) {
    if (cwd === null || word.dynamic || word.text.startsWith("/") || word.text.startsWith("~")) return null;
    return path.posix.normalize(path.posix.join(cwd, word.text)).replace(/(.)\/$/, "$1");
  }

  script(script, { cwd, certain, stopsOnError, extraWords = [], stack = [] }) {
    const commands = shellCommands(script, { stopsOnError });
    if (extraWords.length > 0) {
      const lastCommand = commands.findLast((command) => command.words);
      if (!lastCommand) throw new Error("it passes arguments to an empty npm script");
      lastCommand.words.push(...extraWords);
    }
    let current = cwd;
    for (const command of commands) {
      if (command.reset) {
        current = cwd;
      } else if (command.words[0].text === "cd" && !command.words[0].dynamic) {
        current = command.words.length === 2 ? this.resolveDirectory(current, command.words[1]) : null;
      } else {
        this.command(command.words, { cwd: current, certain: certain && command.certain, stack });
      }
    }
  }

  command(allWords, context) {
    if (allWords.some(({ text }) => text.includes("NODE_OPTIONS"))) {
      throw new Error(`\`${show(allWords)}\` sets NODE_OPTIONS, which can change which tests run`);
    }
    const start = allWords.findIndex(({ text }) => !/^[A-Za-z_]\w*\+?=/.test(text));
    const words = start === -1 ? [] : allWords.slice(start);
    const assignments = start === -1 ? allWords : allWords.slice(0, start);
    this.refuseHiddenTests(assignments);

    const name = words[0]?.text;
    if (name === "node" && words.some(({ text }) => text === "--test")) {
      this.nodeTest(words, context);
    } else if (name !== "npm" || !this.npm(words, context)) {
      this.refuseHiddenTests(words);
    }
  }

  // A command this script does not follow must not look like a test run.
  refuseHiddenTests(words) {
    const text = show(words);
    for (const pattern of [SRC_TEST_MENTION, TEST_RUNNER_MENTION, INDIRECT_NPM_MENTION]) {
      if (pattern.test(text)) {
        throw new Error(`\`${text}\` may run tests, but it is not a plain \`node --test <files>\` or \`npm run <script>\``);
      }
    }
  }

  nodeTest(words, { cwd, certain }) {
    const command = show(words);
    let index = 1;
    let sawTest = false;
    for (; words[index]?.text.startsWith("-"); index += 1) {
      const { text, dynamic } = words[index];
      if (dynamic) throw new Error(`\`${command}\` takes a flag from a variable`);
      if (text === "--import" && words[index + 1] && !words[index + 1].dynamic) {
        index += 1;
      } else if (!NODE_TEST_FLAGS.test(text)) {
        throw new Error(`\`${command}\` uses ${text}, which this check does not know`);
      }
      sawTest ||= text === "--test";
    }
    if (!sawTest) throw new Error(`\`${command}\` has --test after the first file`);
    if (index === words.length) throw new Error(`\`${command}\` names no test file`);
    if (cwd === null) throw new Error(`\`${command}\` runs in a folder this check cannot determine`);

    const files = words.slice(index).flatMap((word) => this.testFiles(word, cwd, command));
    if (files.length > 0 && !certain) {
      throw new Error(`\`${command}\` runs src tests inside shell control flow, or where the shell can skip it or hide its failure`);
    }
    this.runs.push(...files);
  }

  testFiles(word, cwd, command) {
    if (word.dynamic) {
      // The desktop suites pass computed file lists inside apps/desktop. They
      // count for nothing here. Anywhere else the list could hold src tests.
      if (cwd.startsWith("apps/")) return [];
      throw new Error(`\`${command}\` takes its files from a variable`);
    }
    if (word.text.startsWith("-")) throw new Error(`\`${command}\` has a flag after the first file`);
    if (/^[/~]/.test(word.text)) throw new Error(`\`${command}\` names a file outside the repository`);
    const file = path.posix.normalize(path.posix.join(cwd, word.text));
    if (file.startsWith("..")) throw new Error(`\`${command}\` names a file outside the repository`);
    const folder = path.posix.dirname(file);
    const name = path.posix.basename(file);
    if (/[*?[\]{}]/.test(folder)) throw new Error(`\`${command}\` has a pattern in a folder name`);
    if (file !== "src" && !file.startsWith("src/")) {
      if (/[*?[\]{}]/.test(name) && folder === ".") throw new Error(`\`${command}\` has a pattern in a folder name`);
      return [];
    }
    if (/[?[\]{}]|\*\*/.test(name)) throw new Error(`\`${command}\` uses a pattern other than a single *`);

    const absolute = path.join(this.root, file);
    if (!name.includes("*")) {
      if (existsSync(absolute) && statSync(absolute).isDirectory()) throw new Error(`\`${command}\` names a folder, not files`);
      return [file];
    }
    const pattern = new RegExp(`^${name.split("*").map((part) => part.replace(/[.+^$()|\\]/g, "\\$&")).join(".*")}$`);
    const absoluteFolder = path.join(this.root, folder);
    const matches = existsSync(absoluteFolder)
      ? readdirSync(absoluteFolder).filter((entry) => !entry.startsWith(".") && pattern.test(entry))
      : [];
    if (matches.length === 0) throw new Error(`\`${command}\` has the pattern ${file}, which matches no file`);
    return matches.map((entry) => `${folder}/${entry}`);
  }

  // Follows `npm run <script>` and `npm test`. Returns false for other npm
  // commands, such as `npm ci`.
  npm(words, { cwd, certain, stack }) {
    const command = show(words);
    const positionals = [];
    const unknownFlags = [];
    let extraWords = [];
    let directory = cwd;
    for (let index = 1; index < words.length; index += 1) {
      const word = words[index];
      if (word.text === "--") {
        extraWords = words.slice(index + 1);
        break;
      }
      if (word.text === "--prefix" && words[index + 1]) {
        directory = this.resolveDirectory(cwd, words[index + 1]);
        index += 1;
      } else if (word.text.startsWith("-")) {
        unknownFlags.push(word.text);
      } else {
        positionals.push(word);
      }
    }
    const [subcommand, ...rest] = positionals;
    const isRun = ["run", "run-script"].includes(subcommand?.text);
    const isTest = ["test", "t", "tst"].includes(subcommand?.text);
    if (!isRun && !isTest) return false;

    const nameWord = isTest ? { text: "test", dynamic: false } : rest.shift();
    if (!nameWord || nameWord.dynamic) throw new Error(`\`${command}\` does not name its npm script`);
    if (unknownFlags.length > 0) throw new Error(`\`${command}\` uses ${unknownFlags[0]}, which this check does not know`);
    if (directory === null) throw new Error(`\`${command}\` runs in a folder this check cannot determine`);

    const manifest = path.posix.join(directory, "package.json");
    const scripts = existsSync(path.join(this.root, manifest))
      ? JSON.parse(readFileSync(path.join(this.root, manifest), "utf8")).scripts ?? {}
      : {};
    const name = nameWord.text;
    if (typeof scripts[name] !== "string") throw new Error(`\`${command}\` needs the script "${name}", which ${manifest} does not have`);
    const key = `${manifest}#${name}`;
    if (stack.includes(key)) throw new Error(`\`${command}\` runs itself`);

    for (const part of [`pre${name}`, name, `post${name}`]) {
      if (typeof scripts[part] !== "string") continue;
      this.script(scripts[part], {
        cwd: directory,
        certain,
        stopsOnError: false,
        extraWords: part === name ? [...rest, ...extraWords] : [],
        stack: [...stack, key],
      });
    }
    return true;
  }
}

function condition(value) {
  if (value === undefined || value === null) return null;
  return String(value).trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1");
}

function canFailUnseen(entry) {
  return entry["continue-on-error"] !== undefined && entry["continue-on-error"] !== false;
}

// Why a job does not certainly run and count on every change, or null.
function jobDoubt(jobs, name, seen = []) {
  const job = jobs[name];
  if (!job || seen.includes(name)) return `the job "${name}" is not defined, or it waits for itself`;
  const jobCondition = condition(job.if);
  if (jobCondition !== null && jobCondition !== ALWAYS_TRUE_JOB_CONDITION) return `the job "${name}" has the condition "${jobCondition}"`;
  if (canFailUnseen(job)) return `the job "${name}" has continue-on-error`;
  for (const needed of [job.needs ?? []].flat()) {
    const doubt = jobDoubt(jobs, needed, [...seen, name]);
    if (doubt) return doubt;
  }
  return null;
}

function stepDoubt(job, step) {
  if (canFailUnseen(step)) return "the step has continue-on-error";
  const stepCondition = condition(step.if);
  if (stepCondition === null) return null;
  // `matrix.group == 2` runs in exactly one job of the matrix, if 2 is there.
  const match = /^matrix\.([\w-]+) == (?:(\d+)|'([^']*)')$/.exec(stepCondition);
  const matrix = job.strategy?.matrix;
  const values = match && !matrix?.exclude && !matrix?.include ? matrix?.[match[1]] : null;
  if (Array.isArray(values) && values.some((value) => value === (match[2] === undefined ? match[3] : Number(match[2])))) return null;
  return `the step has the condition "${stepCondition}"`;
}

function setsNodeOptions(entry) {
  return JSON.stringify(entry.env ?? {}).includes("NODE_OPTIONS");
}

export function listTestFiles(root, folder = "src") {
  return readdirSync(path.join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const file = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return SKIPPED_FOLDERS.has(entry.name) ? [] : listTestFiles(root, file);
    return TEST_FILE.test(entry.name) ? [file] : [];
  }).sort();
}

// Reads ci.yml. `covered` holds the src files that a job certainly runs,
// `doubtful` the files that only a conditional or non-blocking step names, with
// the reason, `named` every src file with the step that names it, and
// `unreadable` the steps this check cannot follow.
export function readWorkflowCoverage(root) {
  const workflow = parseYaml(readFileSync(path.join(root, WORKFLOW), "utf8"));
  const covered = new Set();
  const doubtful = new Map();
  const named = new Map();
  const unreadable = [];
  const jobs = workflow?.jobs ?? {};

  const pullRequest = workflow?.on?.pull_request;
  if (!pullRequest || pullRequest.paths || pullRequest["paths-ignore"]) {
    unreadable.push(`${WORKFLOW} must run on every pull request, without a paths filter`);
  }
  if (workflow?.defaults || setsNodeOptions(workflow ?? {})) {
    unreadable.push(`${WORKFLOW} sets \`defaults\` or NODE_OPTIONS for every job`);
  }

  for (const [jobName, job] of Object.entries(jobs)) {
    if (job.defaults || setsNodeOptions(job)) unreadable.push(`job "${jobName}" sets \`defaults\` or NODE_OPTIONS`);
    const doubtAboutJob = jobDoubt(jobs, jobName);
    for (const [index, step] of (job.steps ?? []).entries()) {
      if (typeof step.run !== "string") continue;
      const where = `job "${jobName}", step "${step.name ?? index + 1}"`;
      const resolver = new Resolver(root);
      try {
        if (setsNodeOptions(step)) throw new Error("it sets NODE_OPTIONS, which can change which tests run");
        const folder = step["working-directory"];
        resolver.script(step.run, {
          cwd: folder === undefined ? "." : resolver.resolveDirectory(".", { text: folder, dynamic: folder.includes("$") }),
          certain: step.shell === undefined || step.shell === "bash",
          stopsOnError: true,
        });
      } catch (error) {
        unreadable.push(`${where}: ${error.message}`);
        continue;
      }
      const doubt = doubtAboutJob ?? stepDoubt(job, step);
      for (const file of resolver.runs) {
        if (!named.has(file)) named.set(file, where);
        if (doubt) doubtful.set(file, `${where}: ${doubt}`);
        else covered.add(file);
      }
    }
  }
  return { covered, doubtful, named, unreadable };
}

export function readList(root) {
  const list = JSON.parse(readFileSync(path.join(root, LIST), "utf8"));
  if (!Array.isArray(list) || list.some((file) => typeof file !== "string") || new Set(list).size !== list.length) {
    throw new Error(`${LIST} must be a JSON array of file paths, each one once.`);
  }
  return list;
}

export function findProblems(root) {
  const { covered, doubtful, named, unreadable } = readWorkflowCoverage(root);
  const list = readList(root);
  const listed = new Set(list);
  const testFiles = listTestFiles(root);
  const existing = new Set(testFiles);
  const problems = [];
  const report = (title, lines) => {
    if (lines.length > 0) problems.push(`${title}\n${lines.map((line) => `  - ${line}`).join("\n")}`);
  };

  report(
    `This check cannot tell which tests these parts of ${WORKFLOW} run. Write a plain \`node --test <files>\` or \`npm run <script>\` step, or teach scripts/verify-server-test-coverage.mjs the new shape:`,
    unreadable,
  );
  report(
    `${WORKFLOW} names test files that do not exist. Correct the path, or remove it from the step:`,
    [...named].filter(([file]) => !existsSync(path.join(root, file))).map(([file, where]) => `${file} (${where})`),
  );
  report(
    `These test files run in no CI job. Add each one to a test step in ${WORKFLOW} (files that need Postgres go in integration-db-tests). Do not add them to ${LIST}:`,
    testFiles.filter((file) => !covered.has(file) && !listed.has(file))
      .map((file) => (doubtful.has(file) ? `${file} (named, but it does not count: ${doubtful.get(file)})` : file)),
  );
  report(
    `CI now runs these test files. Remove them from ${LIST}:`,
    list.filter((file) => covered.has(file) && existing.has(file)),
  );
  report(
    `These entries of ${LIST} are not test files under src/. Remove them, or correct the path of a file that moved:`,
    list.filter((file) => !existing.has(file)),
  );
  return { problems, testFileCount: testFiles.length, listedCount: list.length };
}

function main() {
  const { problems, testFileCount, listedCount } = findProblems(process.cwd());
  if (problems.length > 0) {
    console.error(problems.join("\n\n"));
    process.exitCode = 1;
    return;
  }
  console.log(`CI runs ${testFileCount - listedCount} of ${testFileCount} test files under src/. ${listedCount} known files still run in no job (${LIST}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
