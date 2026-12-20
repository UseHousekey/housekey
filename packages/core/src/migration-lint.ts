import { splitStatements } from './migrator.js';

const TOKENS = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/g;

/**
 * Blanks out comments and, unless `keepStrings`, string literals, so keyword checks only see SQL
 * code. Quoted identifiers (`"…"`, backticks, `[…]`) are kept as they are, so a `--` or `'` inside
 * one doesn't start a comment or a string.
 */
function codeOnly(statement: string, keepStrings = false): string {
  return statement.replace(TOKENS, (m) => {
    if (m.startsWith('--') || m.startsWith('/*')) return ' ';
    if (m.startsWith("'")) return keepStrings ? m : "''";
    return m;
  });
}

const TRIGGER_START = /^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i;
const TRANSACTION_CONTROL = /(?:^|;)\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/**
 * Splits off the `BEGIN … END` body of a `CREATE TRIGGER` statement, which has its own `;` and
 * `END`. The body ends at the `END` that balances `BEGIN`, counting `CASE … END` inside it;
 * only a `;` may follow. `outer` is the statement without its body.
 */
function splitTrigger(code: string): { outer: string; problem: string | null } {
  if (!TRIGGER_START.test(code)) return { outer: code, problem: null };
  const begin = /\bBEGIN\b/i.exec(code);
  if (!begin) return { outer: code, problem: null };
  let depth = 0;
  const words = /\b(BEGIN|CASE|END)\b/gi;
  words.lastIndex = begin.index;
  for (let word = words.exec(code); word; word = words.exec(code)) {
    depth += word[1]!.toUpperCase() === 'END' ? -1 : 1;
    if (depth > 0) continue;
    const after = code.slice(word.index + word[0].length);
    const problem = /^\s*;?\s*$/.test(after) ? null : 'one statement per step: separate statements with a line "--> statement-breakpoint"';
    return { outer: `${code.slice(0, begin.index)} ${after}`, problem };
  }
  return { outer: code, problem: 'the trigger body has no closing END' };
}

function transactionControlProblem(code: string): string | null {
  const match = TRANSACTION_CONTROL.exec(splitTrigger(code).outer);
  if (!match) return null;
  return `${match[1]!.toUpperCase()} is not allowed: every migration already runs in its own transaction`;
}

/**
 * Checks framework migration SQL. Returns a list of problems (empty when fine).
 * D1 runs each migration inside its own transaction and ignores `PRAGMA foreign_keys` there,
 * so table rebuilds must use `PRAGMA defer_foreign_keys = on` instead.
 */
export function lintCoreMigrationSql(source: string): string[] {
  const problems: string[] = [];
  for (const statement of splitStatements(source)) {
    const code = codeOnly(statement);
    if (/\bPRAGMA\s+foreign_keys\b/i.test(code)) {
      problems.push('PRAGMA foreign_keys has no effect inside a migration; use PRAGMA defer_foreign_keys = on');
    }
    const control = transactionControlProblem(code);
    if (control) problems.push(control);
  }
  return problems;
}

const NAME = "(?:\"([^\"]+)\"|`([^`]+)`|\\[([^\\]]+)\\]|'([^']+)'|([A-Za-z_][A-Za-z0-9_$]*))";
const NAME_AT_START = new RegExp(`^\\s*${NAME}(?:\\s*\\.\\s*${NAME})?`);

/** Reads a possibly schema-qualified name at the start of `text`; `schema` is null when unqualified. */
function readName(text: string): { schema: string | null; name: string } | null {
  const match = NAME_AT_START.exec(text);
  if (!match) return null;
  const first = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]!;
  const second = match[6] ?? match[7] ?? match[8] ?? match[9] ?? match[10];
  return second === undefined ? { schema: null, name: first } : { schema: first, name: second };
}

const IF_NOT_EXISTS = '(?:IF\\s+NOT\\s+EXISTS\\s+)?';

/** Statement kinds a module migration may use; each pattern ends where the object's name starts. */
const MODULE_STATEMENTS: { kind: string; pattern: RegExp }[] = [
  { kind: 'CREATE TABLE', pattern: new RegExp(`^\\s*CREATE\\s+(?:VIRTUAL\\s+)?TABLE\\s+${IF_NOT_EXISTS}`, 'i') },
  { kind: 'CREATE INDEX', pattern: new RegExp(`^\\s*CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+${IF_NOT_EXISTS}`, 'i') },
  { kind: 'CREATE TRIGGER', pattern: new RegExp(`^\\s*CREATE\\s+TRIGGER\\s+${IF_NOT_EXISTS}`, 'i') },
  { kind: 'CREATE VIEW', pattern: new RegExp(`^\\s*CREATE\\s+VIEW\\s+${IF_NOT_EXISTS}`, 'i') },
  { kind: 'ALTER TABLE', pattern: /^\s*ALTER\s+TABLE\s+/i },
  { kind: 'DROP', pattern: /^\s*DROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF\s+EXISTS\s+)?/i },
  { kind: 'INSERT', pattern: /^\s*(?:INSERT|REPLACE)\s+(?:OR\s+\w+\s+)?INTO\s+/i },
  { kind: 'UPDATE', pattern: /^\s*UPDATE\s+(?:OR\s+\w+\s+)?/i },
  { kind: 'DELETE', pattern: /^\s*DELETE\s+FROM\s+/i },
];

const TEMPORARY = /^\s*CREATE\s+(?:TEMP|TEMPORARY)\b/i;
const RESERVED_IDENTIFIER = /(?<![A-Za-z0-9_$])(?:hk|sqlite)_[A-Za-z0-9_$]*/i;
const PERSON_REFERENCE = /\bREFERENCES\s+(?:"hk_person"|`hk_person`|\[hk_person\]|hk_person)(?![A-Za-z0-9_$])/gi;
const FK_ACTION = '(?:SET\\s+NULL|SET\\s+DEFAULT|CASCADE|RESTRICT|NO\\s+ACTION)';
/** What must follow `REFERENCES hk_person`: an optional column, an optional ON UPDATE, then ON DELETE CASCADE or SET NULL. */
const PERSON_DELETE_ACTION = new RegExp(
  `^\\s*(?:\\(\\s*${NAME}\\s*\\))?\\s*(?:ON\\s+UPDATE\\s+${FK_ACTION}\\s+)?ON\\s+DELETE\\s+(?:CASCADE|SET\\s+NULL)\\b`,
  'i',
);

/**
 * Checks one module's migration SQL, statement by statement (split on `--> statement-breakpoint`),
 * and returns a list of problems (empty when fine). The checks catch mistakes, not malicious code: a
 * module is trusted code with full database access. Checked are the kind of each statement, the
 * name of the object it creates, changes, drops or writes, and the table an index or trigger is on:
 * - only CREATE/ALTER/DROP of tables, indexes, triggers and views and INSERT/UPDATE/DELETE, one
 *   statement per step (the `BEGIN … END` body of a trigger belongs to its statement);
 * - names start with `<moduleId>_`, in the main schema (also for `ALTER TABLE … RENAME TO`); no
 *   temporary objects;
 * - no names that look like framework or SQLite objects (`hk_…`, `sqlite_…`, quoted or not), except
 *   a foreign key `REFERENCES hk_person`, which must say `ON DELETE CASCADE` or `ON DELETE SET NULL`;
 * - no `PRAGMA`, `ATTACH`/`DETACH` or transaction control.
 *
 * Not checked: what a statement reads, the statements inside a trigger body, other modules' tables
 * used in sub-selects, and anything a module does through its database handle at runtime.
 */
export function lintModuleMigrationSql(moduleId: string, source: string): string[] {
  const prefix = `${moduleId}_`.toLowerCase();
  const problems: string[] = [];
  const statements = splitStatements(source);
  if (statements.length === 0) problems.push('the migration has no statements');
  for (const statement of statements) {
    const code = codeOnly(statement);
    const withStrings = codeOnly(statement, true);
    const fail = (message: string) => problems.push(`${message} (in "${code.trim().replace(/\s+/g, ' ').slice(0, 60)}")`);
    if (/\bPRAGMA\b/i.test(code)) {
      fail('PRAGMA is not allowed in module migrations; change the schema in steps instead (new table, copy, drop later)');
      continue;
    }
    if (/\b(?:ATTACH|DETACH)\b/i.test(code)) {
      fail('ATTACH and DETACH are not allowed');
      continue;
    }
    const trigger = splitTrigger(code);
    if (trigger.problem) {
      fail(trigger.problem);
      continue;
    }
    const control = transactionControlProblem(code);
    if (control) {
      fail(control);
      continue;
    }
    if (trigger.outer.trim().replace(/;\s*$/, '').includes(';')) {
      fail('one statement per step: separate statements with a line "--> statement-breakpoint"');
      continue;
    }
    if (TEMPORARY.test(code)) {
      fail('temporary objects are not allowed: they vanish with the connection while the migration stays recorded');
      continue;
    }
    const reserved = RESERVED_IDENTIFIER.exec(withStrings.replace(PERSON_REFERENCE, ' '));
    if (reserved) {
      fail(`"${reserved[0]}" looks like a framework object; module SQL may only use REFERENCES hk_person`);
      continue;
    }
    const references = [...code.matchAll(PERSON_REFERENCE)];
    if (references.some((r) => !PERSON_DELETE_ACTION.test(code.slice(r.index + r[0].length)))) {
      fail('a foreign key to hk_person needs ON DELETE CASCADE (data that belongs to the person) or ON DELETE SET NULL (shared data that stays)');
      continue;
    }
    const shape = MODULE_STATEMENTS.find((s) => s.pattern.test(code));
    if (!shape) {
      fail('only CREATE/ALTER/DROP of tables, indexes, triggers and views and INSERT/UPDATE/DELETE are allowed');
      continue;
    }
    const rest = withStrings.replace(shape.pattern, '');
    const target = readName(rest);
    if (!target) {
      fail(`${shape.kind}: cannot read the name`);
      continue;
    }
    const outside = (name: { schema: string | null; name: string }) =>
      (name.schema !== null && name.schema.toLowerCase() !== 'main') || !name.name.toLowerCase().startsWith(prefix);
    if (target.schema !== null && target.schema.toLowerCase() !== 'main') {
      fail(`${shape.kind} ${target.schema}.${target.name}: only the main schema is allowed`);
      continue;
    }
    if (outside(target)) {
      fail(`${shape.kind} ${target.name}: names must start with "${prefix}"`);
      continue;
    }
    if (shape.kind === 'ALTER TABLE') {
      const rename = /^\s*(?:\S+\s*\.\s*)?\S+\s+RENAME\s+TO\s+([\s\S]*)$/i.exec(rest);
      const renamed = rename ? readName(rename[1]!) : null;
      if (rename && (!renamed || outside(renamed))) fail(`ALTER TABLE ${target.name} RENAME TO: the new name must start with "${prefix}" in the main schema`);
    }
    if (shape.kind === 'CREATE INDEX' || shape.kind === 'CREATE TRIGGER') {
      const on = /\bON\s+([\s\S]*)$/i.exec(trigger.outer.replace(shape.pattern, ''));
      const table = on ? readName(on[1]!) : null;
      if (!table || outside(table)) fail(`${shape.kind} ${target.name}: must be on a "${prefix}" table`);
    }
  }
  return problems;
}
