'use strict';
// Pure-JS Node 20+ compatible offline D1 / SQLite adapter.
// Does NOT require 'node:sqlite' so publish-checklist tests run on Node 20 and `--no-experimental-sqlite`.
// Supports the SQLite subset used by d1/ai_budget.sql and edge/src/04d-ai-budget.js,
// including DDL (IF NOT EXISTS, PRIMARY KEY, NOT NULL, DEFAULT, CHECK),
// INSERT ... [SELECT ... | VALUES ...] ON CONFLICT DO UPDATE / DO NOTHING,
// UPDATE ... WHERE ... EXISTS (SELECT ...), SELECT ... ORDER BY / LIMIT, DELETE,
// and true atomic D1 batch() transactions with full table snapshot rollback on any error.

function splitStatements(sql) {
  const out = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inLineComment) {
      if (ch === '\n') { inLineComment = false; cur += ch; }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i++; }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '-' && next === '-') { inLineComment = true; i++; continue; }
      if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    }
    if (ch === "'" && !inDouble) {
      cur += ch;
      if (inSingle && next === "'") { cur += next; i++; }
      else inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (ch === ';' && !inSingle && !inDouble) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'EXISTS',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'ORDER', 'BY', 'ASC', 'DESC', 'LIMIT',
  'OFFSET', 'AS', 'INSERT', 'INTO', 'VALUES', 'ON', 'CONFLICT', 'DO', 'UPDATE',
  'SET', 'NOTHING', 'DELETE', 'CREATE', 'TABLE', 'IF', 'PRIMARY', 'KEY', 'UNIQUE',
  'CHECK', 'DEFAULT', 'WITHOUT', 'ROWID', 'INDEX', 'DROP', 'TRUE', 'FALSE', 'PRAGMA',
  'BEGIN', 'COMMIT', 'ROLLBACK', 'TRANSACTION', 'CONSTRAINT'
]);

function tokenize(sql) {
  const tokens = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'") {
      let val = '';
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { val += "'"; i += 2; continue; }
          i++;
          break;
        }
        val += sql[i++];
      }
      tokens.push({ type: 'string', value: val });
      continue;
    }
    if (ch === '"' || ch === '`') {
      const quote = ch;
      let val = '';
      i++;
      while (i < sql.length && sql[i] !== quote) val += sql[i++];
      i++;
      tokens.push({ type: 'ident', value: val });
      continue;
    }
    if (ch === '?') {
      i++;
      let num = '';
      while (i < sql.length && /\d/.test(sql[i])) num += sql[i++];
      tokens.push({ type: 'param', index: num ? parseInt(num, 10) : null });
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(sql[i + 1]))) {
      let num = '';
      while (i < sql.length && /[\d.]/.test(sql[i])) num += sql[i++];
      tokens.push({ type: 'number', value: num.includes('.') ? parseFloat(num) : parseInt(num, 10) });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let id = '';
      while (i < sql.length && /[A-Za-z0-9_]/.test(sql[i])) id += sql[i++];
      const upper = id.toUpperCase();
      tokens.push({ type: KEYWORDS.has(upper) ? 'kw' : 'ident', value: upper === id || KEYWORDS.has(upper) ? upper : id, raw: id });
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (['<=', '>=', '!=', '<>', '==', '||'].includes(two)) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('(),.=<>+-*/%;'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    throw new Error('FakeD1 SQL parse error near: ' + sql.slice(i, i + 20));
  }
  return tokens;
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.pos = 0;
    this.autoParam = 0;
  }
  peek(offset = 0) { return this.tokens[this.pos + offset] || null; }
  eof() { return this.pos >= this.tokens.length; }
  next() { return this.tokens[this.pos++] || null; }
  isKw(kw, offset = 0) {
    const t = this.peek(offset);
    return !!(t && t.type === 'kw' && t.value === kw);
  }
  isOp(op, offset = 0) {
    const t = this.peek(offset);
    return !!(t && t.type === 'op' && t.value === op);
  }
  matchKw(kw) {
    if (this.isKw(kw)) { this.pos++; return true; }
    return false;
  }
  matchOp(op) {
    if (this.isOp(op)) { this.pos++; return true; }
    return false;
  }
  expectKw(kw) {
    if (!this.matchKw(kw)) {
      const t = this.peek();
      throw new Error(`Expected keyword ${kw}, got ${t ? JSON.stringify(t) : 'EOF'}`);
    }
  }
  expectOp(op) {
    if (!this.matchOp(op)) {
      const t = this.peek();
      throw new Error(`Expected '${op}', got ${t ? JSON.stringify(t) : 'EOF'}`);
    }
  }
  expectIdent() {
    const t = this.next();
    if (!t || (t.type !== 'ident' && t.type !== 'kw')) {
      throw new Error(`Expected identifier, got ${t ? JSON.stringify(t) : 'EOF'}`);
    }
    return t.raw || t.value;
  }
  parseExpr() { return this.parseOr(); }
  parseOr() {
    let left = this.parseAnd();
    while (this.matchKw('OR')) {
      left = { kind: 'bin', op: 'OR', left, right: this.parseAnd() };
    }
    return left;
  }
  parseAnd() {
    let left = this.parseNot();
    while (this.matchKw('AND')) {
      left = { kind: 'bin', op: 'AND', left, right: this.parseNot() };
    }
    return left;
  }
  parseNot() {
    if (this.matchKw('NOT')) {
      return { kind: 'unary', op: 'NOT', expr: this.parseNot() };
    }
    return this.parseCmp();
  }
  parseCmp() {
    let left = this.parseAdd();
    while (true) {
      if (this.matchKw('IS')) {
        const neg = this.matchKw('NOT');
        this.expectKw('NULL');
        left = { kind: 'isnull', expr: left, neg };
        continue;
      }
      if (this.isKw('NOT') && this.isKw('IN', 1)) {
        this.pos += 2;
        left = { kind: 'in', expr: left, list: this.parseInList(), neg: true };
        continue;
      }
      if (this.matchKw('IN')) {
        left = { kind: 'in', expr: left, list: this.parseInList(), neg: false };
        continue;
      }
      const t = this.peek();
      if (t && t.type === 'op' && ['=', '==', '!=', '<>', '<', '<=', '>', '>='].includes(t.value)) {
        this.pos++;
        left = { kind: 'bin', op: t.value === '==' ? '=' : t.value, left, right: this.parseAdd() };
        continue;
      }
      break;
    }
    return left;
  }
  parseInList() {
    this.expectOp('(');
    if (this.isKw('SELECT')) {
      const select = this.parseSelect();
      this.expectOp(')');
      return { kind: 'subquery', select };
    }
    const items = [];
    if (!this.isOp(')')) {
      do { items.push(this.parseExpr()); } while (this.matchOp(','));
    }
    this.expectOp(')');
    return { kind: 'list', items };
  }
  parseAdd() {
    let left = this.parseMul();
    while (true) {
      const t = this.peek();
      if (t && t.type === 'op' && ['+', '-', '||'].includes(t.value)) {
        this.pos++;
        left = { kind: 'bin', op: t.value, left, right: this.parseMul() };
        continue;
      }
      break;
    }
    return left;
  }
  parseMul() {
    let left = this.parseUnary();
    while (true) {
      const t = this.peek();
      if (t && t.type === 'op' && ['*', '/', '%'].includes(t.value)) {
        this.pos++;
        left = { kind: 'bin', op: t.value, left, right: this.parseUnary() };
        continue;
      }
      break;
    }
    return left;
  }
  parseUnary() {
    if (this.matchOp('-')) return { kind: 'unary', op: '-', expr: this.parseUnary() };
    if (this.matchOp('+')) return { kind: 'unary', op: '+', expr: this.parseUnary() };
    return this.parsePrimary();
  }
  parsePrimary() {
    const t = this.peek();
    if (!t) throw new Error('Unexpected end of expression');
    if (t.type === 'number') { this.pos++; return { kind: 'lit', value: t.value }; }
    if (t.type === 'string') { this.pos++; return { kind: 'lit', value: t.value }; }
    if (t.type === 'kw' && t.value === 'NULL') { this.pos++; return { kind: 'lit', value: null }; }
    if (t.type === 'kw' && t.value === 'TRUE') { this.pos++; return { kind: 'lit', value: 1 }; }
    if (t.type === 'kw' && t.value === 'FALSE') { this.pos++; return { kind: 'lit', value: 0 }; }
    if (t.type === 'param') {
      this.pos++;
      const idx = t.index !== null ? t.index : ++this.autoParam;
      return { kind: 'param', index: idx };
    }
    if (t.type === 'kw' && t.value === 'EXISTS') {
      this.pos++;
      this.expectOp('(');
      const select = this.parseSelect();
      this.expectOp(')');
      return { kind: 'exists', select };
    }
    if (t.type === 'kw' && t.value === 'CASE') {
      this.pos++;
      let base = null;
      if (!this.isKw('WHEN')) base = this.parseExpr();
      const branches = [];
      while (this.matchKw('WHEN')) {
        const cond = this.parseExpr();
        this.expectKw('THEN');
        const val = this.parseExpr();
        branches.push({ cond, val });
      }
      let elseExpr = null;
      if (this.matchKw('ELSE')) elseExpr = this.parseExpr();
      this.expectKw('END');
      return { kind: 'case', base, branches, elseExpr };
    }
    if (t.type === 'op' && t.value === '(') {
      this.pos++;
      if (this.isKw('SELECT')) {
        const select = this.parseSelect();
        this.expectOp(')');
        return { kind: 'scalar_subquery', select };
      }
      const expr = this.parseExpr();
      this.expectOp(')');
      return expr;
    }
    if (t.type === 'op' && t.value === '*') {
      this.pos++;
      return { kind: 'star' };
    }
    if (t.type === 'ident' || t.type === 'kw') {
      this.pos++;
      const name = t.raw || t.value;
      if (this.matchOp('(')) {
        const args = [];
        if (!this.isOp(')')) {
          do { args.push(this.parseExpr()); } while (this.matchOp(','));
        }
        this.expectOp(')');
        return { kind: 'call', name: name.toUpperCase(), args };
      }
      if (this.matchOp('.')) {
        const col = this.matchOp('*') ? '*' : this.expectIdent();
        return { kind: 'col', table: name.toLowerCase(), col: col.toLowerCase(), rawCol: col };
      }
      return { kind: 'col', table: null, col: name.toLowerCase(), rawCol: name };
    }
    throw new Error('Unexpected token in expression: ' + JSON.stringify(t));
  }

  parseSelect() {
    this.expectKw('SELECT');
    const cols = [];
    do {
      const expr = this.parseExpr();
      let alias = null;
      if (this.matchKw('AS')) {
        alias = this.expectIdent();
      } else if (this.peek() && this.peek().type === 'ident') {
        alias = this.expectIdent();
      }
      cols.push({ expr, alias });
    } while (this.matchOp(','));

    let from = null;
    if (this.matchKw('FROM')) {
      if (this.matchOp('(')) {
        const sub = this.parseSelect();
        this.expectOp(')');
        let alias = null;
        if (this.matchKw('AS')) alias = this.expectIdent();
        else if (this.peek() && this.peek().type === 'ident') alias = this.expectIdent();
        from = { kind: 'subquery', select: sub, alias };
      } else {
        const table = this.expectIdent();
        let alias = null;
        if (this.matchKw('AS')) alias = this.expectIdent();
        else if (this.peek() && this.peek().type === 'ident') alias = this.expectIdent();
        from = { kind: 'table', table: table.toLowerCase(), alias: alias ? alias.toLowerCase() : null };
      }
    }
    const where = this.matchKw('WHERE') ? this.parseExpr() : null;
    const orderBy = [];
    if (this.matchKw('ORDER')) {
      this.expectKw('BY');
      do {
        const expr = this.parseExpr();
        let dir = 'ASC';
        if (this.matchKw('ASC')) dir = 'ASC';
        else if (this.matchKw('DESC')) dir = 'DESC';
        orderBy.push({ expr, dir });
      } while (this.matchOp(','));
    }
    let limit = null;
    if (this.matchKw('LIMIT')) {
      limit = this.parseExpr();
    }
    return { kind: 'select', cols, from, where, orderBy, limit };
  }

  parseStatement() {
    if (this.matchKw('CREATE')) {
      const unique = this.matchKw('UNIQUE');
      if (this.matchKw('TABLE')) {
        const ifNotExists = this.matchKw('IF') ? (this.expectKw('NOT'), this.expectKw('EXISTS'), true) : false;
        const name = this.expectIdent().toLowerCase();
        this.expectOp('(');
        const columns = [];
        const tableChecks = [];
        let primaryKey = [];
        const uniqueGroups = [];
        while (!this.isOp(')')) {
          if (this.matchKw('CONSTRAINT')) {
            this.expectIdent();
          }
          if (this.matchKw('CHECK')) {
            this.expectOp('(');
            tableChecks.push(this.parseExpr());
            this.expectOp(')');
          } else if (this.matchKw('PRIMARY')) {
            this.expectKw('KEY');
            this.expectOp('(');
            const pkCols = [];
            do { pkCols.push(this.expectIdent().toLowerCase()); } while (this.matchOp(','));
            this.expectOp(')');
            primaryKey = pkCols;
          } else if (this.matchKw('UNIQUE')) {
            this.expectOp('(');
            const uCols = [];
            do { uCols.push(this.expectIdent().toLowerCase()); } while (this.matchOp(','));
            this.expectOp(')');
            uniqueGroups.push(uCols);
          } else {
            const colName = this.expectIdent().toLowerCase();
            let colType = '';
            const nextTok = this.peek();
            if (nextTok && nextTok.type === 'ident') {
              colType = this.next().value.toUpperCase();
            }
            const colDef = { name: colName, type: colType, notNull: false, hasDefault: false, defaultExpr: null, checks: [], primaryKey: false, unique: false };
            while (!this.isOp(',') && !this.isOp(')')) {
              if (this.matchKw('CONSTRAINT')) {
                this.expectIdent();
              } else if (this.matchKw('PRIMARY')) {
                this.expectKw('KEY');
                colDef.primaryKey = true;
                primaryKey = [colName];
              } else if (this.matchKw('NOT')) {
                this.expectKw('NULL');
                colDef.notNull = true;
              } else if (this.matchKw('NULL')) {
                colDef.notNull = false;
              } else if (this.matchKw('UNIQUE')) {
                colDef.unique = true;
                uniqueGroups.push([colName]);
              } else if (this.matchKw('DEFAULT')) {
                colDef.hasDefault = true;
                colDef.defaultExpr = this.parseUnary();
              } else if (this.matchKw('CHECK')) {
                this.expectOp('(');
                colDef.checks.push(this.parseExpr());
                this.expectOp(')');
              } else {
                // Consume unknown type modifier/constraint token safely.
                this.next();
              }
            }
            columns.push(colDef);
          }
          if (!this.matchOp(',')) break;
        }
        this.expectOp(')');
        if (this.matchKw('WITHOUT')) this.expectKw('ROWID');
        return { kind: 'create_table', name, ifNotExists, columns, primaryKey, tableChecks, uniqueGroups };
      }
      if (this.matchKw('INDEX')) {
        const ifNotExists = this.matchKw('IF') ? (this.expectKw('NOT'), this.expectKw('EXISTS'), true) : false;
        const name = this.expectIdent().toLowerCase();
        this.expectKw('ON');
        const table = this.expectIdent().toLowerCase();
        this.expectOp('(');
        const cols = [];
        do {
          cols.push(this.expectIdent().toLowerCase());
          if (this.matchKw('ASC')) {} else if (this.matchKw('DESC')) {}
        } while (this.matchOp(','));
        this.expectOp(')');
        return { kind: 'create_index', name, table, cols, unique, ifNotExists };
      }
      throw new Error('Unsupported CREATE statement');
    }
    if (this.matchKw('DROP')) {
      this.expectKw('TABLE');
      const ifExists = this.matchKw('IF') ? (this.expectKw('EXISTS'), true) : false;
      const name = this.expectIdent().toLowerCase();
      return { kind: 'drop_table', name, ifExists };
    }
    if (this.isKw('SELECT')) return this.parseSelect();
    if (this.matchKw('INSERT')) {
      this.expectKw('INTO');
      const table = this.expectIdent().toLowerCase();
      let cols = null;
      if (this.matchOp('(')) {
        cols = [];
        do { cols.push(this.expectIdent().toLowerCase()); } while (this.matchOp(','));
        this.expectOp(')');
      }
      let source;
      if (this.matchKw('VALUES')) {
        const rows = [];
        do {
          this.expectOp('(');
          const vals = [];
          do { vals.push(this.parseExpr()); } while (this.matchOp(','));
          this.expectOp(')');
          rows.push(vals);
        } while (this.matchOp(','));
        source = { kind: 'values', rows };
      } else if (this.isKw('SELECT')) {
        source = this.parseSelect();
      } else {
        throw new Error('Expected VALUES or SELECT in INSERT');
      }
      let onConflict = null;
      if (this.matchKw('ON')) {
        this.expectKw('CONFLICT');
        let targetCols = null;
        if (this.matchOp('(')) {
          targetCols = [];
          do { targetCols.push(this.expectIdent().toLowerCase()); } while (this.matchOp(','));
          this.expectOp(')');
        }
        this.expectKw('DO');
        if (this.matchKw('NOTHING')) {
          onConflict = { targetCols, action: 'nothing' };
        } else {
          this.expectKw('UPDATE');
          this.expectKw('SET');
          const sets = [];
          do {
            const col = this.expectIdent().toLowerCase();
            this.expectOp('=');
            const expr = this.parseExpr();
            sets.push({ col, expr });
          } while (this.matchOp(','));
          const where = this.matchKw('WHERE') ? this.parseExpr() : null;
          onConflict = { targetCols, action: 'update', sets, where };
        }
      }
      return { kind: 'insert', table, cols, source, onConflict };
    }
    if (this.matchKw('UPDATE')) {
      const table = this.expectIdent().toLowerCase();
      this.expectKw('SET');
      const sets = [];
      do {
        const col = this.expectIdent().toLowerCase();
        this.expectOp('=');
        const expr = this.parseExpr();
        sets.push({ col, expr });
      } while (this.matchOp(','));
      const where = this.matchKw('WHERE') ? this.parseExpr() : null;
      return { kind: 'update', table, sets, where };
    }
    if (this.matchKw('DELETE')) {
      this.expectKw('FROM');
      const table = this.expectIdent().toLowerCase();
      const where = this.matchKw('WHERE') ? this.parseExpr() : null;
      return { kind: 'delete', table, where };
    }
    if (this.matchKw('PRAGMA') || this.matchKw('BEGIN') || this.matchKw('COMMIT') || this.matchKw('ROLLBACK')) {
      while (!this.eof()) this.next();
      return { kind: 'noop' };
    }
    throw new Error('Unsupported SQL statement');
  }
}

function parseSql(sql) {
  const parser = new Parser(tokenize(sql));
  const stmt = parser.parseStatement();
  if (!parser.eof()) {
    throw new Error('Unexpected trailing SQL tokens: ' + JSON.stringify(parser.peek()));
  }
  return stmt;
}

function sqlTruthy(v) {
  return v !== null && v !== undefined && v !== 0 && v !== false && v !== '';
}

function sqlCompare(a, b) {
  if (a === null || a === undefined) return (b === null || b === undefined) ? 0 : -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function sqlEquals(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  return a === b ? 1 : 0;
}

class FakeSqliteEngine {
  constructor() {
    this.tables = new Map();
    this.uniqueIndexes = new Map();
  }

  snapshot() {
    const snap = new Map();
    for (const [name, tbl] of this.tables.entries()) {
      snap.set(name, tbl.rows.map(r => ({ ...r })));
    }
    return snap;
  }

  restore(snap) {
    for (const [name, rows] of snap.entries()) {
      const tbl = this.tables.get(name);
      if (tbl) tbl.rows = rows.map(r => ({ ...r }));
    }
  }

  evalExpr(expr, scope, params) {
    switch (expr.kind) {
      case 'lit':
        return expr.value;
      case 'param': {
        const idx = expr.index - 1;
        if (idx < 0 || idx >= params.length) return null;
        const v = params[idx];
        return v === undefined ? null : v;
      }
      case 'col': {
        if (expr.table === 'excluded') {
          if (!scope.excluded) throw new Error('excluded table not in scope');
          return Object.prototype.hasOwnProperty.call(scope.excluded, expr.col) ? scope.excluded[expr.col] : null;
        }
        if (expr.table) {
          const target = scope.aliases && scope.aliases[expr.table];
          if (target && Object.prototype.hasOwnProperty.call(target, expr.col)) return target[expr.col];
          if (scope.row && (!scope.tableName || scope.tableName === expr.table)) {
            if (Object.prototype.hasOwnProperty.call(scope.row, expr.col)) return scope.row[expr.col];
          }
          if (scope.parent) return this.evalExpr(expr, scope.parent, params);
          return null;
        }
        if (scope.row && Object.prototype.hasOwnProperty.call(scope.row, expr.col)) {
          return scope.row[expr.col];
        }
        if (scope.parent) return this.evalExpr(expr, scope.parent, params);
        throw new Error('no such column: ' + expr.rawCol);
      }
      case 'unary': {
        const v = this.evalExpr(expr.expr, scope, params);
        if (expr.op === 'NOT') return v === null ? null : (sqlTruthy(v) ? 0 : 1);
        if (v === null || v === undefined) return null;
        return expr.op === '-' ? -Number(v) : +Number(v);
      }
      case 'isnull': {
        const v = this.evalExpr(expr.expr, scope, params);
        const isNull = v === null || v === undefined;
        return (expr.neg ? !isNull : isNull) ? 1 : 0;
      }
      case 'in': {
        const lhs = this.evalExpr(expr.expr, scope, params);
        let values;
        if (expr.list.kind === 'subquery') {
          const res = this.execSelect(expr.list.select, params, scope);
          values = res.map(r => Object.values(r)[0]);
        } else {
          values = expr.list.items.map(it => this.evalExpr(it, scope, params));
        }
        if (lhs === null || lhs === undefined) return null;
        let hasNull = false;
        for (const v of values) {
          if (v === null || v === undefined) { hasNull = true; continue; }
          if (lhs === v) return expr.neg ? 0 : 1;
        }
        if (hasNull) return null;
        return expr.neg ? 1 : 0;
      }
      case 'exists': {
        const rows = this.execSelect(expr.select, params, scope);
        return rows.length > 0 ? 1 : 0;
      }
      case 'scalar_subquery': {
        const rows = this.execSelect(expr.select, params, scope);
        if (!rows.length) return null;
        const firstVal = Object.values(rows[0])[0];
        return firstVal === undefined ? null : firstVal;
      }
      case 'case': {
        const baseVal = expr.base ? this.evalExpr(expr.base, scope, params) : null;
        for (const br of expr.branches) {
          const condVal = this.evalExpr(br.cond, scope, params);
          const match = expr.base ? (sqlEquals(baseVal, condVal) === 1) : sqlTruthy(condVal);
          if (match) return this.evalExpr(br.val, scope, params);
        }
        return expr.elseExpr ? this.evalExpr(expr.elseExpr, scope, params) : null;
      }
      case 'call': {
        const args = expr.args.map(a => this.evalExpr(a, scope, params));
        switch (expr.name) {
          case 'COALESCE':
          case 'IFNULL':
            for (const a of args) if (a !== null && a !== undefined) return a;
            return null;
          case 'MAX':
            if (args.some(a => a === null || a === undefined)) return null;
            return args.reduce((m, v) => (v > m ? v : m));
          case 'MIN':
            if (args.some(a => a === null || a === undefined)) return null;
            return args.reduce((m, v) => (v < m ? v : m));
          case 'ABS':
            return args[0] === null || args[0] === undefined ? null : Math.abs(Number(args[0]));
          case 'RAISE': {
            const action = String(args[0] || '').toUpperCase();
            if (action === 'IGNORE') return null;
            throw new Error('SQLITE_CONSTRAINT: ' + String(args[1] || 'RAISE'));
          }
          default:
            throw new Error('Unsupported SQL function: ' + expr.name);
        }
      }
      case 'bin': {
        if (expr.op === 'AND') {
          const l = this.evalExpr(expr.left, scope, params);
          if (l !== null && !sqlTruthy(l)) return 0;
          const r = this.evalExpr(expr.right, scope, params);
          if (r !== null && !sqlTruthy(r)) return 0;
          if (l === null || r === null) return null;
          return 1;
        }
        if (expr.op === 'OR') {
          const l = this.evalExpr(expr.left, scope, params);
          if (sqlTruthy(l)) return 1;
          const r = this.evalExpr(expr.right, scope, params);
          if (sqlTruthy(r)) return 1;
          if (l === null || r === null) return null;
          return 0;
        }
        const l = this.evalExpr(expr.left, scope, params);
        const r = this.evalExpr(expr.right, scope, params);
        if (l === null || l === undefined || r === null || r === undefined) return null;
        switch (expr.op) {
          case '=': return l === r ? 1 : 0;
          case '!=':
          case '<>': return l !== r ? 1 : 0;
          case '<': return l < r ? 1 : 0;
          case '<=': return l <= r ? 1 : 0;
          case '>': return l > r ? 1 : 0;
          case '>=': return l >= r ? 1 : 0;
          case '+': return Number(l) + Number(r);
          case '-': return Number(l) - Number(r);
          case '*': return Number(l) * Number(r);
          case '/': {
            const d = Number(r);
            if (d === 0) return null;
            return Number.isInteger(l) && Number.isInteger(r) ? Math.trunc(Number(l) / d) : Number(l) / d;
          }
          case '%': return Number(r) === 0 ? null : Number(l) % Number(r);
          case '||': return String(l) + String(r);
          default: throw new Error('Unsupported operator: ' + expr.op);
        }
      }
      default:
        throw new Error('Unsupported expression kind: ' + expr.kind);
    }
  }

  validateRow(tbl, row, ignoreIndex = -1) {
    for (const col of tbl.columns) {
      const val = row[col.name];
      if (col.notNull && (val === null || val === undefined)) {
        throw new Error(`SQLITE_CONSTRAINT: NOT NULL constraint failed: ${tbl.name}.${col.name}`);
      }
      for (const chk of col.checks) {
        const res = this.evalExpr(chk, { row, tableName: tbl.name }, []);
        if (res !== null && !sqlTruthy(res)) {
          throw new Error(`SQLITE_CONSTRAINT: CHECK constraint failed: ${tbl.name}.${col.name}`);
        }
      }
    }
    for (const chk of tbl.tableChecks) {
      const res = this.evalExpr(chk, { row, tableName: tbl.name }, []);
      if (res !== null && !sqlTruthy(res)) {
        throw new Error(`SQLITE_CONSTRAINT: CHECK constraint failed: ${tbl.name}`);
      }
    }
    for (const keyGroup of tbl.uniqueConstraints) {
      if (keyGroup.some(c => row[c] === null || row[c] === undefined)) continue;
      for (let i = 0; i < tbl.rows.length; i++) {
        if (i === ignoreIndex) continue;
        const other = tbl.rows[i];
        if (keyGroup.every(c => other[c] === row[c])) {
          throw new Error(`SQLITE_CONSTRAINT: UNIQUE constraint failed: ${tbl.name}.${keyGroup.join(',')}`);
        }
      }
    }
  }

  findConflictIndex(tbl, row, targetCols) {
    const groups = targetCols ? [targetCols] : tbl.uniqueConstraints;
    for (const grp of groups) {
      if (!grp.length || grp.some(c => row[c] === null || row[c] === undefined)) continue;
      for (let i = 0; i < tbl.rows.length; i++) {
        if (grp.every(c => tbl.rows[i][c] === row[c])) return i;
      }
    }
    return -1;
  }

  isAggregateSelect(stmt) {
    return stmt.cols.some(c => c.expr.kind === 'call' && ['COUNT', 'SUM'].includes(c.expr.name));
  }

  evalSelectExpr(expr, rows, scope, params) {
    if (expr.kind === 'call' && expr.name === 'COUNT') {
      if (expr.args.length === 1 && expr.args[0].kind === 'star') return rows.length;
      return rows.filter(r => this.evalExpr(expr.args[0], { ...scope, row: r }, params) !== null).length;
    }
    if (expr.kind === 'call' && expr.name === 'SUM') {
      if (!rows.length) return null;
      let total = 0;
      let hasNonNull = false;
      for (const r of rows) {
        const v = this.evalExpr(expr.args[0], { ...scope, row: r }, params);
        if (v !== null && v !== undefined) { total += Number(v); hasNonNull = true; }
      }
      return hasNonNull ? total : null;
    }
    return this.evalExpr(expr, scope, params);
  }

  execSelect(stmt, params, parentScope = null) {
    let sourceRows;
    let tableName = null;
    let aliasName = null;
    if (!stmt.from) {
      sourceRows = [{}];
    } else if (stmt.from.kind === 'subquery') {
      sourceRows = this.execSelect(stmt.from.select, params, parentScope);
      aliasName = stmt.from.alias;
    } else {
      const tbl = this.tables.get(stmt.from.table);
      if (!tbl) throw new Error('no such table: ' + stmt.from.table);
      tableName = tbl.name;
      aliasName = stmt.from.alias;
      sourceRows = tbl.rows;
    }

    const filtered = [];
    for (const r of sourceRows) {
      const scope = { row: r, tableName, aliases: aliasName ? { [aliasName]: r } : null, parent: parentScope };
      if (!stmt.where || sqlTruthy(this.evalExpr(stmt.where, scope, params))) {
        filtered.push(r);
      }
    }

    if (this.isAggregateSelect(stmt)) {
      const outRow = {};
      const scope = { row: filtered[0] || {}, tableName, parent: parentScope };
      stmt.cols.forEach((c, idx) => {
        const key = c.alias || (c.expr.kind === 'col' ? c.expr.rawCol : `col_${idx}`);
        outRow[key] = this.evalSelectExpr(c.expr, filtered, scope, params);
      });
      return [outRow];
    }

    const sorted = [...filtered];
    if (stmt.orderBy.length) {
      sorted.sort((ra, rb) => {
        for (const ob of stmt.orderBy) {
          const va = this.evalExpr(ob.expr, { row: ra, tableName, parent: parentScope }, params);
          const vb = this.evalExpr(ob.expr, { row: rb, tableName, parent: parentScope }, params);
          const cmp = sqlCompare(va, vb);
          if (cmp !== 0) return ob.dir === 'DESC' ? -cmp : cmp;
        }
        return 0;
      });
    }

    const limited = stmt.limit !== null
      ? sorted.slice(0, Math.max(0, Number(this.evalExpr(stmt.limit, { row: {}, parent: parentScope }, params))))
      : sorted;

    return limited.map(r => {
      const scope = { row: r, tableName, aliases: aliasName ? { [aliasName]: r } : null, parent: parentScope };
      const out = {};
      for (let i = 0; i < stmt.cols.length; i++) {
        const c = stmt.cols[i];
        if (c.expr.kind === 'star') {
          Object.assign(out, r);
          continue;
        }
        const key = c.alias || (c.expr.kind === 'col' ? c.expr.rawCol : `col_${i}`);
        out[key] = this.evalExpr(c.expr, scope, params);
      }
      return out;
    });
  }

  exec(sql, params = []) {
    const stmts = splitStatements(sql);
    let last = { isSelect: false, rows: [], changes: 0 };
    for (const single of stmts) {
      last = this.execSingle(parseSql(single), params);
    }
    return last;
  }

  execSingle(ast, params = []) {
    switch (ast.kind) {
      case 'noop':
        return { isSelect: false, rows: [], changes: 0 };
      case 'create_table': {
        if (this.tables.has(ast.name)) {
          if (ast.ifNotExists) return { isSelect: false, rows: [], changes: 0 };
          throw new Error(`table ${ast.name} already exists`);
        }
        const uniqueConstraints = [...ast.uniqueGroups];
        if (ast.primaryKey.length) uniqueConstraints.unshift(ast.primaryKey);
        this.tables.set(ast.name, {
          name: ast.name,
          columns: ast.columns,
          primaryKey: ast.primaryKey,
          tableChecks: ast.tableChecks,
          uniqueConstraints,
          rows: []
        });
        return { isSelect: false, rows: [], changes: 0 };
      }
      case 'create_index': {
        const tbl = this.tables.get(ast.table);
        if (!tbl) throw new Error('no such table: ' + ast.table);
        if (this.uniqueIndexes.has(ast.name)) {
          if (ast.ifNotExists) return { isSelect: false, rows: [], changes: 0 };
          throw new Error(`index ${ast.name} already exists`);
        }
        this.uniqueIndexes.set(ast.name, ast);
        if (ast.unique) tbl.uniqueConstraints.push(ast.cols);
        return { isSelect: false, rows: [], changes: 0 };
      }
      case 'drop_table': {
        if (!this.tables.has(ast.name)) {
          if (ast.ifExists) return { isSelect: false, rows: [], changes: 0 };
          throw new Error('no such table: ' + ast.name);
        }
        this.tables.delete(ast.name);
        return { isSelect: false, rows: [], changes: 0 };
      }
      case 'select': {
        const rows = this.execSelect(ast, params);
        return { isSelect: true, rows, changes: 0 };
      }
      case 'insert': {
        const tbl = this.tables.get(ast.table);
        if (!tbl) throw new Error('no such table: ' + ast.table);
        const colNames = ast.cols || tbl.columns.map(c => c.name);
        for (const c of colNames) {
          if (!tbl.columns.some(tc => tc.name === c)) throw new Error(`table ${tbl.name} has no column named ${c}`);
        }
        let inputRows;
        if (ast.source.kind === 'values') {
          inputRows = ast.source.rows.map(exprs => {
            if (exprs.length !== colNames.length) {
              throw new Error(`table ${tbl.name} has ${colNames.length} columns but ${exprs.length} values were supplied`);
            }
            return exprs.map(e => this.evalExpr(e, { row: {} }, params));
          });
        } else {
          const selected = this.execSelect(ast.source, params);
          inputRows = selected.map(obj => {
            const vals = Object.values(obj);
            if (vals.length !== colNames.length) {
              throw new Error(`table ${tbl.name} has ${colNames.length} columns but ${vals.length} values were supplied`);
            }
            return vals;
          });
        }

        let changes = 0;
        for (const vals of inputRows) {
          const candidate = {};
          for (const col of tbl.columns) {
            candidate[col.name] = col.hasDefault ? this.evalExpr(col.defaultExpr, { row: {} }, []) : null;
          }
          for (let i = 0; i < colNames.length; i++) {
            candidate[colNames[i]] = vals[i] === undefined ? null : vals[i];
          }

          const conflictIdx = ast.onConflict
            ? this.findConflictIndex(tbl, candidate, ast.onConflict.targetCols)
            : -1;

          if (conflictIdx >= 0) {
            if (ast.onConflict.action === 'nothing') continue;
            const existing = tbl.rows[conflictIdx];
            const scope = { row: existing, tableName: tbl.name, excluded: candidate };
            if (ast.onConflict.where && !sqlTruthy(this.evalExpr(ast.onConflict.where, scope, params))) {
              continue;
            }
            const updated = { ...existing };
            for (const s of ast.onConflict.sets) {
              if (!tbl.columns.some(tc => tc.name === s.col)) throw new Error(`no such column: ${s.col}`);
              updated[s.col] = this.evalExpr(s.expr, scope, params);
            }
            this.validateRow(tbl, updated, conflictIdx);
            tbl.rows[conflictIdx] = updated;
            changes++;
          } else {
            this.validateRow(tbl, candidate, -1);
            tbl.rows.push(candidate);
            changes++;
          }
        }
        return { isSelect: false, rows: [], changes };
      }
      case 'update': {
        const tbl = this.tables.get(ast.table);
        if (!tbl) throw new Error('no such table: ' + ast.table);
        let changes = 0;
        for (let i = 0; i < tbl.rows.length; i++) {
          const existing = tbl.rows[i];
          const scope = { row: existing, tableName: tbl.name };
          if (ast.where && !sqlTruthy(this.evalExpr(ast.where, scope, params))) continue;
          const updated = { ...existing };
          for (const s of ast.sets) {
            if (!tbl.columns.some(tc => tc.name === s.col)) throw new Error(`no such column: ${s.col}`);
            updated[s.col] = this.evalExpr(s.expr, scope, params);
          }
          this.validateRow(tbl, updated, i);
          tbl.rows[i] = updated;
          changes++;
        }
        return { isSelect: false, rows: [], changes };
      }
      case 'delete': {
        const tbl = this.tables.get(ast.table);
        if (!tbl) throw new Error('no such table: ' + ast.table);
        const kept = [];
        let changes = 0;
        for (const existing of tbl.rows) {
          const scope = { row: existing, tableName: tbl.name };
          if (!ast.where || sqlTruthy(this.evalExpr(ast.where, scope, params))) changes++;
          else kept.push(existing);
        }
        tbl.rows = kept;
        return { isSelect: false, rows: [], changes };
      }
      default:
        throw new Error('Unsupported AST kind: ' + ast.kind);
    }
  }
}

function createFakeD1(ddlSql = '', opts = {}) {
  const engine = new FakeSqliteEngine();
  if (ddlSql) engine.exec(ddlSql);

  const state = {
    queries: 0,
    batches: 0,
    rollbacks: 0,
    throwPrepare: typeof opts.throwPrepare === 'function' ? opts.throwPrepare : !!opts.throwPrepare,
    throwQuery: typeof opts.throwQuery === 'function' ? opts.throwQuery : !!opts.throwQuery,
    failResult: typeof opts.failResult === 'function' ? opts.failResult : !!opts.failResult,
    failBatchUnknown: typeof opts.failBatchUnknown === 'function' ? opts.failBatchUnknown : !!opts.failBatchUnknown
  };

  const shouldThrow = (flag, sql, params, phase) =>
    typeof flag === 'function' ? !!flag(sql, params, phase) : !!flag;

  let txQueue = Promise.resolve();
  const serialize = fn => {
    const run = txQueue.then(fn, fn);
    txQueue = run.catch(() => {});
    return run;
  };

  const db = {
    exec(sql) {
      engine.exec(sql);
    },
    prepare(sql) {
      return {
        all(...params) { return engine.exec(sql, params).rows; },
        get(...params) { return engine.exec(sql, params).rows[0] || undefined; },
        run(...params) { return { changes: engine.exec(sql, params).changes }; }
      };
    }
  };

  const makeStmt = (sql, params = []) => {
    const execAll = () => {
      state.queries++;
      if (shouldThrow(state.throwQuery, sql, params, 'all')) throw new Error('synthetic D1 query failure');
      if (shouldThrow(state.failResult, sql, params, 'all')) return { success: false, results: [] };
      const res = engine.exec(sql, params);
      return { success: true, results: res.rows, meta: { changes: 0 } };
    };
    const execRun = () => {
      state.queries++;
      if (shouldThrow(state.throwQuery, sql, params, 'run')) throw new Error('synthetic D1 write failure');
      if (shouldThrow(state.failResult, sql, params, 'run')) return { success: false, meta: { changes: 0 } };
      const res = engine.exec(sql, params);
      return { success: true, results: [], meta: { changes: res.changes } };
    };
    return {
      _sql: sql,
      _params: params,
      bind(...bound) { return makeStmt(sql, bound); },
      async all() { return serialize(() => execAll()); },
      async run() { return serialize(() => execRun()); },
      async first(colName) {
        const res = await serialize(() => execAll());
        const firstRow = res.results[0] || null;
        if (!firstRow) return null;
        return colName ? (Object.prototype.hasOwnProperty.call(firstRow, colName) ? firstRow[colName] : null) : firstRow;
      }
    };
  };

  const d1 = {
    prepare(sql) {
      if (shouldThrow(state.throwPrepare, sql, [], 'prepare')) throw new Error('synthetic D1 prepare failure');
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      return serialize(() => {
        state.batches++;
        if (shouldThrow(state.throwQuery, 'BATCH', stmts, 'batch')) throw new Error('synthetic D1 batch failure');
        const snap = engine.snapshot();
        const out = [];
        try {
          for (const stmt of stmts) {
            const upper = stmt._sql.trim().toUpperCase();
            if (upper.startsWith('SELECT')) {
              state.queries++;
              if (shouldThrow(state.throwQuery, stmt._sql, stmt._params, 'all')) throw new Error('synthetic D1 query failure');
              if (shouldThrow(state.failResult, stmt._sql, stmt._params, 'all')) {
                engine.restore(snap);
                state.rollbacks++;
                return stmts.map(() => ({ success: false, results: [], meta: { changes: 0 } }));
              }
              const res = engine.exec(stmt._sql, stmt._params);
              out.push({ success: true, results: res.rows, meta: { changes: 0 } });
            } else {
              state.queries++;
              if (shouldThrow(state.throwQuery, stmt._sql, stmt._params, 'run')) throw new Error('synthetic D1 write failure');
              if (shouldThrow(state.failResult, stmt._sql, stmt._params, 'run')) {
                engine.restore(snap);
                state.rollbacks++;
                return stmts.map(() => ({ success: false, results: [], meta: { changes: 0 } }));
              }
              const res = engine.exec(stmt._sql, stmt._params);
              out.push({ success: true, results: [], meta: { changes: res.changes } });
            }
          }
          if (shouldThrow(state.failBatchUnknown, 'BATCH_COMMIT', stmts, 'after_commit')) {
            throw new Error('synthetic D1 settlement outcome unknown');
          }
          return out;
        } catch (err) {
          if (!err || err.message !== 'synthetic D1 settlement outcome unknown') {
            engine.restore(snap);
            state.rollbacks++;
          }
          throw err;
        }
      });
    }
  };

  const rows = () => engine.exec('SELECT window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at FROM ai_budget_ledger ORDER BY window_key').rows;
  const row = key => engine.exec('SELECT * FROM ai_budget_ledger WHERE window_key = ?', [key]).rows[0] || null;
  const reservations = () => engine.exec('SELECT * FROM ai_budget_reservations ORDER BY created_at, reservation_id').rows;
  const reservation = id => engine.exec('SELECT * FROM ai_budget_reservations WHERE reservation_id = ?', [id]).rows[0] || null;

  return { db, d1, state, rows, row, reservations, reservation, engine };
}

module.exports = {
  createFakeD1,
  FakeSqliteEngine,
  splitStatements,
  parseSql
};
