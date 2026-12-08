import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { HubProblem, operation, type FleetRoutes } from '../hub/server.js'

interface Token { readonly value: string; readonly bare: boolean }

const sqlToken = /\s+|--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"]|"")*"|'(?:[^']|'')*'|`(?:[^`]|``)*`|\[[^\]]*\]|[\p{L}_\u0080-\u{10ffff}][\p{L}\p{N}_$\u0080-\u{10ffff}]*|./guy
const statementTypes = new Set(['select', 'insert', 'replace', 'update', 'delete', 'create', 'drop', 'alter'])
const forbidden = /^(?:_fleet_|sqlite_|pragma_|load_extension$|readfile$|writefile$|eval$|fts3_tokenizer$)/i

function invalid(message: string): never {
  throw new HubProblem(400, 'SQL_FORBIDDEN', message)
}

function tokenize(sql: string): Token[] {
  const tokens: Token[] = []
  sqlToken.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = sqlToken.exec(sql))) {
    const text = match[0]
    if (/^\s/u.test(text) || text.startsWith('--') || text.startsWith('/*')) continue
    const first = text[0]
    const quoted = first === '"' || first === "'" || first === '`' || first === '['
    const value = quoted ? text.slice(1, -1).replace(/""|''|``/g, pair => pair[0]) : text
    if (forbidden.test(value)) invalid('System tables and privileged SQL functions are inaccessible')
    tokens.push({ value: value.toLowerCase(), bare: !quoted })
  }
  const end = tokens.findIndex(token => token.bare && token.value === ';')
  if (end !== -1 && end !== tokens.length - 1) invalid('Submit one SQL statement per call')
  return end === -1 ? tokens : tokens.slice(0, end)
}

function authorize(sql: string, readOnly: boolean): void {
  if (sql.includes('\0')) invalid('SQL cannot contain NUL characters')
  const tokens = tokenize(sql)
  const keyword = (index: number) => tokens[index]?.bare ? tokens[index].value : undefined
  let command = keyword(0)
  if (command === 'with') {
    let depth = 0
    command = undefined
    for (const [index, token] of tokens.entries()) {
      if (!token.bare) continue
      if (token.value === '(') depth++
      if (token.value === ')') depth--
      if (index && depth === 0 && statementTypes.has(token.value)) {
        command = token.value
        break
      }
    }
  }
  if (readOnly) {
    if (command !== 'select') invalid('sql.query accepts read-only SELECT statements')
    return
  }
  if (!command || !statementTypes.has(command) || command === 'select') invalid('sql.exec accepts app_* DDL and DML')
  if (command !== 'create' && command !== 'drop' && command !== 'alter') return

  const type = keyword(1) === 'unique' && command === 'create' ? 2 : 1
  if (keyword(type) !== 'table' && keyword(type) !== 'index') invalid('Only ordinary app_* tables and indexes may be defined')
  let name = type + 1
  if (keyword(name) === 'if' && keyword(name + 1) === 'not' && keyword(name + 2) === 'exists') name += 3
  else if (keyword(name) === 'if' && keyword(name + 1) === 'exists') name += 2
  if (tokens[name]?.value === 'main' && keyword(name + 1) === '.') name += 2
  if (!tokens[name]?.value.startsWith('app_')) invalid('SQL definitions must use the app_ prefix')
  const rename = tokens.findIndex((_, index) => keyword(index) === 'rename' && keyword(index + 1) === 'to')
  if (rename !== -1 && !tokens[rename + 2]?.value.startsWith('app_')) invalid('Renamed tables must use the app_ prefix')
}

const sqlInput = z.strictObject({
  sql: z.string().min(1).max(24_000),
  params: z.array(z.union([z.string(), z.number(), z.null()])).max(100).default([]),
})

function jsonValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    const number = Number(value)
    return Number.isSafeInteger(number) ? number : value.toString()
  }
  if (value instanceof Uint8Array) return { base64: Buffer.from(value).toString('base64') }
  return value
}

export class SqlModule {
  constructor(private readonly state: DatabaseSync, routes: FleetRoutes) {
    routes.register('sql', {
      description: 'Share lightweight structured coordination in SQLite app_* tables.',
      operations: {
        query: operation('Read app_* tables with a SELECT and optional bound parameters.', sqlInput, ['lead', 'worker'],
          ({ sql, params }) => this.query(sql, params)),
        exec: operation('Execute one transactional app_* DDL or DML statement.', sqlInput, ['lead', 'worker'],
          ({ sql, params }) => this.exec(sql, params)),
      },
    })
  }

  private query(sql: string, params: (string | number | null)[]): { rows: unknown[], truncated: boolean } {
    authorize(sql, true)
    this.state.exec('PRAGMA query_only = ON')
    try {
      const statement = this.state.prepare(sql)
      statement.setReadBigInts(true)
      const rows: unknown[] = []
      for (const row of statement.iterate(...params)) {
        if (rows.length === 200) return { rows, truncated: true }
        rows.push(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, jsonValue(value)])))
      }
      return { rows, truncated: false }
    } catch (error) {
      throw new HubProblem(400, 'SQL_ERROR', error instanceof Error ? error.message : 'Query failed')
    } finally {
      this.state.exec('PRAGMA query_only = OFF')
    }
  }

  private exec(sql: string, params: (string | number | null)[]): { changes: number } {
    authorize(sql, false)
    this.state.exec('BEGIN IMMEDIATE')
    try {
      const result = this.state.prepare(sql).run(...params)
      this.state.exec('COMMIT')
      return { changes: Number(result.changes) }
    } catch (error) {
      if (this.state.isTransaction) this.state.exec('ROLLBACK')
      throw new HubProblem(400, 'SQL_ERROR', error instanceof Error ? error.message : 'Statement failed')
    }
  }
}
