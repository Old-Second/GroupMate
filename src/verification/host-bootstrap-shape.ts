import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'

export const HOST_BOOTSTRAP_MAX_LINES = 200

const ALLOWED_TOP_LEVEL_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.ImportDeclaration,
  ts.SyntaxKind.VariableStatement,
  ts.SyntaxKind.ExpressionStatement,
  ts.SyntaxKind.ExportDeclaration
])

const FORBIDDEN_SRC_IMPORT = /(?:^|\/)(?:utils|client|apps|server)\//

export interface HostBootstrapShapeAuditResult {
  readonly indexLineCount: number
  readonly functionDeclarations: number
  readonly disallowedTopLevelStatements: readonly string[]
  readonly forbiddenSrcLegacyImports: readonly string[]
  readonly forbiddenSrcConfigIdentifiers: readonly string[]
  readonly passed: boolean
}

async function listTypeScriptFiles (directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...await listTypeScriptFiles(full))
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(full)
    }
  }
  return files
}

export async function auditHostBootstrapShape (
  projectRoot: string
): Promise<HostBootstrapShapeAuditResult> {
  const root = path.resolve(projectRoot)
  const indexPath = path.join(root, 'index.js')
  const indexSource = await readFile(indexPath, 'utf8')
  const indexLineCount = indexSource.split(/\r?\n/).length
  const indexAst = ts.createSourceFile('index.js', indexSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)

  let functionDeclarations = 0
  const countFunctions = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node)) functionDeclarations += 1
    ts.forEachChild(node, countFunctions)
  }
  countFunctions(indexAst)

  const disallowedTopLevelStatements: string[] = []
  for (const statement of indexAst.statements) {
    if (!ALLOWED_TOP_LEVEL_KINDS.has(statement.kind)) {
      disallowedTopLevelStatements.push(ts.SyntaxKind[statement.kind] ?? String(statement.kind))
    }
  }

  const forbiddenSrcLegacyImports: string[] = []
  const forbiddenSrcConfigIdentifiers: string[] = []
  const tsFiles = await listTypeScriptFiles(path.join(root, 'src'))
  for (const file of tsFiles) {
    const relative = path.relative(root, file).replace(/\\/g, '/')
    const contents = await readFile(file, 'utf8')
    const ast = ts.createSourceFile(relative, contents, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text
        if (spec.startsWith('.') && FORBIDDEN_SRC_IMPORT.test(spec)) {
          forbiddenSrcLegacyImports.push(`${relative}:${spec}`)
        }
      }
      if (ts.isIdentifier(node) && node.text === 'Config') {
        const parent = node.parent
        const isPropertyAccess = ts.isPropertyAccessExpression(parent) && parent.name === node
        const isPropertyAssignment = ts.isPropertyAssignment(parent) && parent.name === node
        if (!isPropertyAccess && !isPropertyAssignment) {
          forbiddenSrcConfigIdentifiers.push(relative)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(ast)
  }

  const uniqueConfig = Object.freeze([...new Set(forbiddenSrcConfigIdentifiers)].sort())
  const uniqueImports = Object.freeze([...new Set(forbiddenSrcLegacyImports)].sort())
  const uniqueDisallowed = Object.freeze([...disallowedTopLevelStatements])
  const passed =
    indexLineCount <= HOST_BOOTSTRAP_MAX_LINES &&
    functionDeclarations === 0 &&
    uniqueDisallowed.length === 0 &&
    uniqueImports.length === 0 &&
    uniqueConfig.length === 0

  return Object.freeze({
    indexLineCount,
    functionDeclarations,
    disallowedTopLevelStatements: uniqueDisallowed,
    forbiddenSrcLegacyImports: uniqueImports,
    forbiddenSrcConfigIdentifiers: uniqueConfig,
    passed
  })
}
