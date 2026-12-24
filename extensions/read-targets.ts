// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for Pi Live Compact from
// dsh-live-compact/penro-read-targets.js.
import { posix } from "node:path";

// ---------------------------------------------------------------------------
// Archive path recognition: Pi keeps archives as sidecars next to the session
// file (`<session>.spine.jsonl`, `<session>.penro.jsonl`). Anything that names
// one of them (directly, via a shell command operand, or through a PTC probe)
// is reading the compact archive rather than the user's source files.
// ---------------------------------------------------------------------------

const MAX_PROBE_PATH = 4096;

const toPosix = (path: string) => path.replaceAll("\\", "/");
const basename = (path: string) => posix.basename(toPosix(path));
/**
 * Resolve a token to a canonical path-like form, preserving the UNC authority
 * while collapsing `.`/`..` segments on every host. Tokens may be prefixed
 * with `@` (file-reference syntax).
 */
export function normalizeReadPath(path: string): string {
  const value = toPosix(path.replace(/^@/, ""));
  const full = posix.normalize(value);
  return value.startsWith("//") && !full.startsWith("//") ? "/" + full : full;
}

/**
 * Split a token into its path-shaped prefix and trailing decoration
 * (`:12`, `#L10-L20`, `?query`) so a shell operand like `foo.ts:12` can be
 * classified by its path portion only.
 */
function stripTrailing(path: string): string {
  let out = path.replace(/\^/g, "");
  const query = out.search(/[?#]/);
  if (query >= 0) out = out.slice(0, query);
  // Windows drive colon is part of the root, never a line number.
  const line = out.lastIndexOf(":");
  if (line > 0 && /^:\d+$/.test(out.slice(line))) out = out.slice(0, line);
  return out;
}

const archiveSuffix = /\.(?:spine|penro)\.jsonl$/i;

/**
 * True when the path names a Pi archive sidecar: either a concrete file whose
 * basename ends in `.spine.jsonl` / `.penro.jsonl`, or a directory named after
 * one. Plain files (`app.ts`, `notes.jsonl`, `.penro.json`), look-alike names
 * (`xpenro.jsonl`, `penro.jsonl.bak`) and ordinary relative paths are rejected.
 */
export function isArchivePath(raw: string): boolean {
  const path = raw.trim();
  if (!path || path.length > MAX_PROBE_PATH) return false;
  // Reject URLs and flag-like tokens that are not paths.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(path)) return false;
  if (path.startsWith("-") && !path.startsWith("--")) {
    const rest = path.slice(1);
    // `-foo/x.spine.jsonl` is a relative path, not an option.
    if (!/[\\/]/.test(rest)) return false;
  }
  // Tilde is an absolute home root on both hosts.
  const expanded = path.startsWith("~/") || path.startsWith("~\\") ? "/" + path.slice(2) : path;
  const normalized = normalizeReadPath(stripTrailing(expanded));
  const base = basename(normalized);
  // A path ending with a separator names a directory; accept a directory only
  // when its name is itself an archive name (the sidecar directory form).
  return archiveSuffix.test(base);
}

// ---------------------------------------------------------------------------
// Tool vocabulary
// ---------------------------------------------------------------------------

/** Tools whose arguments are reads of files and whose results can hit the archive. */
const directReadTools = new Set([
  "read", "read_file", "read_lines", "view", "view_file", "fs_read",
  "grep", "rg", "search",
]);
const searchTools = new Set(["search", "grep", "rg"]);
const nonReadTools = new Set([
  "write", "write_file", "edit", "edit_file", "replace_file", "delete", "delete_file",
  "remove", "rm", "mv", "move", "mkdir",
]);
const contextTools = new Set(["live_compact_context", "penro_context", "spine_recall"]);
const shells = new Set(["bash", "sh", "shell", "zsh", "exec", "exec_command", "run_command"]);
const ptcTools = new Set(["run_code", "ptc", "code", "js", "python", "execute"]);
const pathFields = new Set([
  "path", "paths", "file", "files", "file_path", "filePath", "filename",
  "directory", "directories", "target", "uri",
]);
const splitInputs = /[\s"'\x60()[\]{},;=<>|&]+/;
const nonReadCommands = new Set([
  ":", "echo", "printf", "tee", "ls", "ll", "la", "dir", "rm", "rmdir", "mv", "cp", "touch",
  "stat", "mkdir", "chmod", "chown", "ln", "test", "[", "[[", "true", "false", "cd", "pwd",
  "export", "unset", "basename", "dirname", "realpath", "readlink", "find", "git",
]);
const optionValues: Record<string, string[]> = {
  head: ["-n", "-c", "--lines", "--bytes"],
  tail: ["-n", "-c", "--lines", "--bytes"],
  cut: ["-d", "-f", "-b", "-c", "--delimiter", "--fields", "--bytes", "--characters"],
  grep: ["-A", "-B", "-C", "-m", "--include", "--exclude"],
  rg: ["-A", "-B", "-C", "-m", "-g", "--glob", "-t", "--type"],
  awk: ["-F", "-v"],
  jq: ["-L"],
};

const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface InputToken {
  text: string;
  literal: boolean;
  shell: boolean;
}

// Take only input operands. A grep pattern, sed program or output destination
// may itself name an archive, so they must not count as reads.
function commandInputs([command, ...args]: string[]): string[] {
  if (!command) return [];
  const tool = basename(command);
  if (nonReadCommands.has(tool) || tool.includes("=")) return [];
  const takesProgram = ["grep", "rg", "sed", "awk", "jq"].includes(tool);
  let needsProgram = takesProgram;
  let options = true;
  const files: string[] = [];
  // `cd`/`pushd`/`popd` name a working directory, not a file to read.
  if (tool === "cd" || tool === "pushd" || tool === "popd") return [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === "--") {
      options = false;
    } else if (options && arg.startsWith("-") && arg !== "-") {
      if (arg === "-") continue;
      if (tool === "sed" && (/^-[^-]*i/.test(arg) || arg.startsWith("--in-place"))) return [];
      if (tool === "rg" && (arg === "--files" || arg === "--type-list")) return [];
      if (takesProgram && /^(-[ef]|--(regexp|expression|file)(=|$))/.test(arg)) {
        if (/^(-[ef]|--(regexp|expression|file))$/.test(arg)) i++;
        needsProgram = false;
      } else if (tool === "jq" && ["--arg", "--argjson"].includes(arg)) {
        i += 2;
      } else if (Object.hasOwn(optionValues, tool) && optionValues[tool].includes(arg)) {
        i++;
      } else if (!takesProgram && arg.includes("=")) {
        files.push(arg.slice(arg.indexOf("=") + 1));
      }
    } else if (needsProgram) {
      needsProgram = false;
    } else {
      files.push(arg);
    }
  }
  return files;
}

function commandArgs(words: string[]): string[] {
  let start = 0;
  while (start < words.length) {
    while (start < words.length && assignment.test(words[start])) start++;
    const name = words[start] ? basename(words[start]) : "";
    if (name === "env") {
      start++;
      while (words[start] && words[start].startsWith("-")) start++;
      continue;
    }
    if (name === "command") {
      start++;
      while (words[start] && words[start].startsWith("-")) {
        if (words[start] === "--") {
          start++;
          break;
        }
        start++;
      }
      continue;
    }
    break;
  }
  return words.slice(start);
}

// A heredoc belongs to the command that declares it, even in a pipeline.
function heredoc(command: string, start: number, delimiter: string, stripTabs: boolean) {
  let line = start;
  while (line < command.length) {
    const newline = command.indexOf("\n", line);
    const end = newline < 0 ? command.length : newline;
    const text = command.slice(line, end);
    if ((stripTabs ? text.replace(/^\t+/, "") : text) === delimiter) {
      return { body: command.slice(start, line), end };
    }
    line = end + 1;
  }
  return { body: command.slice(start), end: command.length };
}

/**
 * Extract literal command words from a shell string and return the file
 * operands of any read-like command plus every redirected target. Quoted
 * operators stay inside their word; shell input is never evaluated.
 */
export function shellInputs(command: string): InputToken[] {
  const files: InputToken[] = [];
  let args: string[] = [];
  let redirected: string | undefined;
  let heredocEnd = -1;
  let word: string | undefined;
  let quotedWord = false;
  let quote = "";
  let redirect = "";
  let i = 0;

  const finishWord = () => {
    if (word !== undefined && (redirect === "<<" || redirect === "<<-")) {
      const start = (heredocEnd >= 0 ? heredocEnd : command.indexOf("\n", i)) + 1;
      if (start > 0) {
        const doc = heredoc(command, start, word, redirect === "<<-");
        redirected = doc.body;
        heredocEnd = doc.end;
      }
    }
    if (word !== undefined && !redirect) args.push(word);
    if (word !== undefined && redirect === "<") redirected = word;
    if (word !== undefined) redirect = "";
    word = undefined;
    quotedWord = false;
  };

  let skip = false;
  let success: boolean | undefined;

  const finishCommand = (operator: string) => {
    finishWord();
    if (operator === "\n" && heredocEnd >= 0) {
      i = heredocEnd;
      heredocEnd = -1;
    }
    if (redirected) args.push("--", redirected);
    if (!skip) {
      const resolved = commandArgs(args);
      const first = resolved[0];
      for (const operand of commandInputs(resolved)) {
        files.push({ text: operand, literal: true, shell: true });
      }
      success = first === "false" ? false : ["true", ":", "echo"].includes(first) ? true : undefined;
    }
    skip = (operator === "&&" && success === false) || (operator === "||" && success === true);
    args = [];
    redirected = undefined;
    redirect = "";
  };

  for (; i <= command.length; i++) {
    const c = command[i] ?? "\n";
    if (c === "\\" && quote !== "'") {
      const next = command[i + 1];
      // Unquoted words keep `\` as a Windows path separator before ordinary
      // path characters while leaving POSIX escapes (`\cat`, `\&`, `\ `) intact.
      const isUncLead = !word && next === "\\" && /[\p{L}\p{N}_.-]/u.test(command[i + 2] ?? "");
      const isPathChar = Boolean(next && /[\p{L}\p{N}_.-]/u.test(next));
      const separator =
        quote === '"'
          ? Boolean(next && !'"\\$`\n'.includes(next))
          : Boolean(isUncLead || (isPathChar && (word ? true : /^\\[^\s"';&|<>]*(?:\\(?=[A-Za-z0-9_.-]))/.test(command.slice(i)))));
      if (separator) {
        word = (word ?? "") + c;
        continue;
      }
      if (++i >= command.length) return files;
      if (command[i] !== "\n") {
        quotedWord = true;
        word = (word ?? "") + command[i];
      }
    } else if (quote) {
      if (c === quote) quote = "";
      else word = (word ?? "") + c;
    } else if (c === '"' || c === "'") {
      quote = c;
      quotedWord = true;
      word ??= "";
    } else if (c === "#" && word === undefined) {
      while (i < command.length && command[i] !== "\n") i++;
      finishCommand("\n");
    } else if (c === "&" && command[i + 1] === ">") {
      finishWord();
      redirect = ">";
      i += command[i + 2] === ">" ? 2 : 1;
    } else if (c === ">" || c === "<") {
      if (!quotedWord && word && /^\d+$/.test(word)) word = undefined;
      finishWord();
      if (c === "<" && command[i + 1] === "<") {
        redirect = command[i + 2] === "<" ? "<<<" : command[i + 2] === "-" ? "<<-" : "<<";
        i += redirect.length - 1;
      } else if (command[i + 1] === "&") {
        redirect = c + "&";
        i++;
      } else {
        redirect = c;
      }
    } else if (";&|\n".includes(c)) {
      const double = (c === "&" || c === "|") && command[i + 1] === c;
      finishCommand(double ? c + c : c);
      if (double) i++;
    } else if (/\s/.test(c)) {
      finishWord();
    } else {
      word = (word ?? "") + c;
    }
  }
  return files;
}

function argumentsOf(raw: unknown): Record<string, unknown> | undefined {
  try {
    const args = typeof raw === "string" ? JSON.parse(raw) : raw;
    return args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Candidate read inputs of a tool call, each tagged literal when it comes from
 * a path-named argument (so spaces inside it are not split).
 */
function readInputs(tool: string, args: Record<string, unknown>): InputToken[] {
  if (nonReadTools.has(tool) || contextTools.has(tool)) return [];
  if (tool === "str_replace_editor" && args.command !== "view") return [];
  if (shells.has(tool) || tool === "pwsh" || tool === "powershell") {
    const command = args.command ?? args.cmd;
    return typeof command === "string" ? shellInputs(command) : [];
  }
  const result: InputToken[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown, key: string, literal = false) => {
    if (searchTools.has(tool) && ["query", "pattern", "regexp"].includes(key)) return;
    literal = pathFields.has(key);
    if (typeof value === "string") {
      result.push({ text: value, literal, shell: false });
    } else if (value && typeof value === "object" && !seen.has(value as object)) {
      seen.add(value as object);
      for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
        visit(child, name, literal);
      }
    }
  };
  for (const [key, value] of Object.entries(args)) visit(value, key);
  return result;
}

function inputTokens({ text, literal, shell }: InputToken): string[] {
  // A real quoted path may contain spaces. Inline programs and heredocs may
  // contain several quoted paths, so retain upstream token boundaries there.
  return literal && (!shell || !/["'`\r\n()[\]{},;]/.test(text)) ? [text] : text.split(splitInputs);
}

export function reusePaths(tool: string, args: unknown): string[] {
  const parsed = argumentsOf(args);
  if (!parsed || !isReadTool(tool)) return [];
  const paths = new Set<string>();
  for (const input of readInputs(tool, parsed)) {
    for (const raw of inputTokens(input)) {
      if (!raw || raw.length > 4096 || raw.startsWith("-") || isArchivePath(raw)) continue;
      if (!input.literal && !/\.[a-z0-9]{1,12}$/i.test(raw)) continue;
      const path = normalizeReadPath(raw);
      if (path) paths.add(path);
    }
  }
  return [...paths];
}

function isReadTool(tool: string): boolean {
  return directReadTools.has(tool) || shells.has(tool) || tool === "str_replace_editor" ||
    tool === "pwsh" || tool === "powershell";
}

// ---------------------------------------------------------------------------
// PTC (run_code) probes: an inline program counts as a pure read only when it
// contains nothing but read probes of archive paths and uses no write or
// dynamic-execution construct. This is deliberately conservative: anything
// unrecognized is not a read.
// ---------------------------------------------------------------------------

// Read probes addressed at `tools.<read>(...)`. The argument is whatever literal
// follows the name; only archive-shaped literals make the probe a read.
const ptcReadProbe = /\btools\s*\.\s*(read_file|read_lines|read|view_file|view|fs_read|grep|rg|search)\s*\(/g;
const ptcIdent = /\b[A-Za-z_$][\w$]*\b/g;

// Constructs that turn a program into something other than a literal probe.
const ptcForbidden = [
  /\b(?:write|write_file|edit|edit_file|replace_file|delete|delete_file|remove|rm|mv|move|mkdir|bash|sh|shell|exec|exec_command|run_command|spawn|execSync|execFile|http|fetch|subprocess|open|apply_patch)\b/,
  /\b(?:import|require|eval|Function|process|globalThis|global|Deno|Bun)\b/,
  /`/,
  /\b(?:for|while|do|switch|try|catch|throw|class)\b/,
  /\bnew\s+\w+/,
  /=>/,
];

// Filler words that can occur around calls without being identifiers.
const ptcAllowedWords = new Set(["await", "const", "let", "var", "return", "async"]);

interface PtcProbe {
  tool: string;
  literal: string | null;
}

/**
 * Parse the body of a `tools.<read>(...)` call starting at the opening
 * parenthesis. Returns the single string literal argument if the argument list
 * is a single string literal (optionally `{ path: "..." }`), plus the index
 * just past the closing parenthesis.
 */
function parseProbeCall(
  code: string,
  open: number,
): { literal: string | null; end: number; inner: string } | null {
  let depth = 0;
  let quote = "";
  let close = -1;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return null;
  const inner = code.slice(open + 1, close).trim();
  const end = close + 1;
  if (!inner) return { literal: null, end, inner };
  // A single quoted literal, possibly followed by an option object we ignore.
  const single = readQuoted(inner);
  if (single !== null) return { literal: single, end, inner };
  if (!inner.startsWith("{")) return { literal: null, end, inner };
  // `{ path: "...", ...options }`: only the leading path literal identifies the probe.
  const field = /^\{\s*(?:["']?([A-Za-z_]+)["']?\s*:\s*)?/.exec(inner);
  if (!field) return { literal: null, end, inner };
  const key = field[1];
  if (key !== undefined && !["path", "file_path", "filePath", "file", "filename"].includes(key)) {
    return { literal: null, end, inner };
  }
  return { literal: readQuoted(inner.slice(field[0].length)), end, inner };
}

// Parse a leading string literal from `text`, returning its unescaped value.
function readQuoted(text: string): string | null {
  const quote = text[0];
  if (quote !== '"' && quote !== "'") return null;
  for (let i = 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return unescapeJs(text.slice(1, i));
  }
  return null;
}

function unescapeJs(text: string): string {
  return text.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, esc: string) => {
    if (esc[0] === "u" || esc[0] === "x") {
      const hex = esc[1] === "{" ? esc.slice(2, -1) : esc.slice(1);
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return esc === "n" ? "\n" : esc === "t" ? "\t" : esc === "r" ? "\r" : esc;
  });
}

/**
 * Recognize a non-empty pure-read PTC `run_code` program: it must contain at
 * least one `tools.<read>(...)` probe whose literal argument is a path, and
 * after the probe calls are blanked out nothing but trivial filler remains
 * (no writes, loops, bindings used as dynamic arguments, imports or shell
 * access).
 */
function parsePtcProbes(code: string, accept: (literal: string) => boolean): boolean {
  const trimmed = code.trim();
  if (!trimmed) return false;
  if (ptcForbidden.some((re) => re.test(trimmed))) return false;
  ptcReadProbe.lastIndex = 0;
  let found = false;
  let stripped = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = ptcReadProbe.exec(trimmed))) {
    const open = match.index + match[0].length - 1;
    const call = parseProbeCall(trimmed, open);
    if (!call || call.literal === null || !accept(call.literal)) return false;
    if (/\b(?:write|save)_?file\s*\(/.test(call.inner)) return false;
    found = true;
    stripped += trimmed.slice(cursor, match.index) + " ";
    cursor = call.end;
    ptcReadProbe.lastIndex = call.end;
  }
  if (!found) return false;
  stripped += trimmed.slice(cursor);
  // Nothing but punctuation and filler words may remain.
  const words = stripped.match(ptcIdent) ?? [];
  if (words.some((w) => !ptcAllowedWords.has(w))) return false;
  // Reject assignments, comparisons, and stray operators that could rebind or
  // branch around the probes; a probe's value must never flow anywhere else.
  if (/[=<>+*%!&|^~-]/.test(stripped)) return false;
  return true;
}

function ptcCode(args: Record<string, unknown>): string | undefined {
  const code = args.code ?? args.source ?? args.program ?? args.script;
  return typeof code === "string" ? code : undefined;
}

function ptcArchiveRead(args: Record<string, unknown>): boolean {
  const code = ptcCode(args);
  return code !== undefined && parsePtcProbes(code, isArchivePath);
}

/**
 * True when the tool call reads (or searches for) a Pi archive sidecar
 * (`<session>.spine.jsonl` / `<session>.penro.jsonl`), directly through a read
 * tool or shell, or inside a pure-read PTC program. Ordinary source paths are
 * never misclassified.
 */
export function isArchiveRead(name: string, args: unknown): boolean {
  if (typeof name !== "string" || !name) return false;
  const parsed = argumentsOf(args);
  if (!parsed) return false;
  if (ptcTools.has(name)) return ptcArchiveRead(parsed);
  if (!isReadTool(name)) return false;
  // A search pattern that merely mentions an archive name is not a read of it;
  // only path-named arguments (or shell operands) count.
  for (const input of readInputs(name, parsed)) {
    if (!input.literal) continue;
    for (const value of inputTokens(input)) {
      if (!value || value === "-") continue;
      if (isArchivePath(value)) return true;
    }
  }
  return false;
}

/**
 * True when the call is a pure read of ordinary (non-archive) sources: a read
 * tool, a shell read command without destructive operands, or a non-empty pure
 * read `run_code` program. Writes, edits, and anything ambiguous are false.
 */
export function isPureRead(name: string, args: unknown): boolean {
  if (typeof name !== "string" || !name) return false;
  const parsed = argumentsOf(args);
  if (!parsed) return false;
  if (ptcTools.has(name)) {
    const code = ptcCode(parsed);
    return code !== undefined && parsePtcProbes(code, (literal) => Boolean(literal.trim()));
  }
  if (!isReadTool(name)) return false;
  // Input extraction alone cannot prove an entire shell command is read-only.
  if (shells.has(name) || name === "pwsh" || name === "powershell") {
    const command = parsed.command ?? parsed.cmd;
    if (typeof command !== "string" || !/^\s*(?:cat|head|tail)\s+[-\w./ ]+$/u.test(command)) return false;
  }
  const inputs = readInputs(name, parsed);
  if (inputs.length === 0) return false;
  // A read tool whose inputs include an archive is still a read, but callers
  // that need archive classification should use isArchiveRead first.
  return inputs.some((input) => inputTokens(input).some((v) => Boolean(v) && v !== "-"));
}
