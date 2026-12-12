import { defineRule } from "@oxlint/plugins";

import type { ESTree, SourceCode } from "@oxlint/plugins";

const SKIP_FILE_PATTERN =
  /(?:\.(?:test|spec|flow|gen)\.[cm]?[jt]sx?$|(?:^|\/)(?:benchmarks|examples|tools\/oxlint)\/|(?:^|\/)(?:micro-|benchmark-))/i;

const FS_PROMISES_MODULES: ReadonlySet<string> = new Set(["node:fs/promises", "fs/promises"]);
const FS_MODULES: ReadonlySet<string> = new Set(["node:fs", "fs"]);

const FS_ASYNC_METHODS: ReadonlySet<string> = new Set([
  "readFile",
  "writeFile",
  "appendFile",
  "stat",
  "lstat",
  "unlink",
  "rm",
  "mkdir",
  "readdir",
  "copyFile",
  "rename",
  "access",
  "chmod",
  "realpath",
  "utimes",
]);

const KNOWN_FS_RECEIVERS: ReadonlySet<string> = new Set(["fs", "fsp", "fsPromises", "promises"]);

const BUN_FILE_READ_METHODS: ReadonlySet<string> = new Set([
  "text",
  "json",
  "bytes",
  "arrayBuffer",
  "exists",
]);

const LIFECYCLE_CLEANUP_METHODS: ReadonlySet<string> = new Set([
  "close",
  "dispose",
  "destroy",
  "shutdown",
  "disconnect",
  "terminate",
]);

const PROMISE_COMBINATORS: ReadonlySet<string> = new Set(["catch", "finally", "then"]);

const RETRY_DELAY_HELPERS: ReadonlySet<string> = new Set(["sleep", "delay", "setTimeout"]);

const NON_DESCENDING_NODE_TYPES: ReadonlySet<string> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

type ChildVisitor = (node: ESTree.Node, parent: ESTree.Node | null) => boolean | void;

interface FileFsBindings {
  readonly namedMethods: Map<string, string>;
  readonly promiseNamespaces: Set<string>;
  readonly fsNamespaces: Set<string>;
}

interface FlaggedOperation {
  readonly messageId: "independentIoAwaitInLoop" | "independentCleanupAwaitInLoop";
  readonly operation: string;
  readonly argNodes: readonly ESTree.Node[];
}

function shouldSkipFile(filename: string): boolean {
  const normalized = filename.replaceAll("\\", "/");
  return SKIP_FILE_PATTERN.test(normalized);
}

function unwrapExpression(node: ESTree.Node): ESTree.Node {
  let current: ESTree.Node = node;
  while (true) {
    switch (current.type) {
      case "ChainExpression":
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
        current = current.expression;
        break;
      default:
        return current;
    }
  }
}

function staticPropertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }
  if (
    node.computed &&
    node.property.type === "Literal" &&
    typeof node.property.value === "string"
  ) {
    return node.property.value;
  }
  return null;
}

function getCallMethodName(call: ESTree.CallExpression): string | null {
  const callee = unwrapExpression(call.callee);
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression") return staticPropertyName(callee);
  return null;
}

function isWaitOrPollHelperName(name: string): boolean {
  return (
    name === "sleep" ||
    name === "delay" ||
    name === "wait" ||
    name === "setTimeout" ||
    /^waitFor/i.test(name) ||
    /^poll/i.test(name)
  );
}

function unwrapPromiseCombinators(node: ESTree.Node): ESTree.Node {
  let current = unwrapExpression(node);
  while (current.type === "CallExpression") {
    const callee = unwrapExpression(current.callee);
    if (callee.type !== "MemberExpression") break;
    const method = staticPropertyName(callee);
    if (method === null || !PROMISE_COMBINATORS.has(method)) break;
    const receiver = unwrapExpression(callee.object);
    if (receiver.type !== "CallExpression") break;
    current = receiver;
  }
  return current;
}

function isAstNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function walkAst(
  root: ESTree.Node,
  visitorKeys: Readonly<Record<string, readonly string[]>>,
  visit: ChildVisitor,
  parent: ESTree.Node | null = null,
): void {
  const shouldContinue = visit(root, parent);
  if (shouldContinue === false) return;
  const keys = visitorKeys[root.type];
  if (keys === undefined) return;
  for (const key of keys) {
    const child: unknown = Reflect.get(root, key);
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isAstNode(item)) {
          walkAst(item, visitorKeys, visit, root);
        }
      }
    } else if (isAstNode(child)) {
      walkAst(child, visitorKeys, visit, root);
    }
  }
}

function collectPatternIdentifiers(
  pattern: ESTree.Node | null | undefined,
  out: Set<string>,
): void {
  if (pattern === null || pattern === undefined) return;
  switch (pattern.type) {
    case "Identifier":
      out.add(pattern.name);
      return;
    case "ArrayPattern":
      for (const elem of pattern.elements) {
        collectPatternIdentifiers(elem, out);
      }
      return;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        if (prop.type === "RestElement") {
          collectPatternIdentifiers(prop.argument, out);
        } else {
          collectPatternIdentifiers(prop.value, out);
        }
      }
      return;
    case "AssignmentPattern":
      collectPatternIdentifiers(pattern.left, out);
      return;
    case "RestElement":
      collectPatternIdentifiers(pattern.argument, out);
      return;
    default:
      return;
  }
}

function collectReferencedIdentifiers(
  root: ESTree.Node,
  visitorKeys: Readonly<Record<string, readonly string[]>>,
  out: Set<string>,
): void {
  walkAst(root, visitorKeys, (node, parent) => {
    if (node.type === "Identifier") {
      if (parent !== null) {
        if (parent.type === "MemberExpression" && !parent.computed && parent.property === node) {
          return false;
        }
        if (
          parent.type === "Property" &&
          !parent.computed &&
          !parent.shorthand &&
          parent.key === node
        ) {
          return false;
        }
        if (parent.type === "LabeledStatement" && parent.label === node) {
          return false;
        }
      }
      out.add(node.name);
    }
    return true;
  });
}

function containsSetTimeoutCall(
  node: ESTree.Node,
  visitorKeys: Readonly<Record<string, readonly string[]>>,
): boolean {
  let found = false;
  walkAst(node, visitorKeys, (current) => {
    if (found) return false;
    if (current.type === "CallExpression") {
      const name = getCallMethodName(current);
      if (name === "setTimeout") {
        found = true;
        return false;
      }
    }
    return true;
  });
  return found;
}

function isAwaitedWaitHelper(
  awaitNode: ESTree.AwaitExpression,
  visitorKeys: Readonly<Record<string, readonly string[]>>,
): boolean {
  const target = unwrapPromiseCombinators(awaitNode.argument);
  if (target.type === "CallExpression") {
    const name = getCallMethodName(target);
    if (name !== null && isWaitOrPollHelperName(name)) return true;
  }
  if (target.type === "NewExpression") {
    const callee = unwrapExpression(target.callee);
    if (callee.type === "Identifier" && callee.name === "Promise") {
      for (const arg of target.arguments) {
        if (containsSetTimeoutCall(arg, visitorKeys)) return true;
      }
    }
  }
  return false;
}

function isBunFileCall(node: ESTree.Node): ESTree.CallExpression | null {
  const unwrapped = unwrapExpression(node);
  if (unwrapped.type !== "CallExpression") return null;
  const callee = unwrapExpression(unwrapped.callee);
  if (callee.type !== "MemberExpression") return null;
  const obj = unwrapExpression(callee.object);
  if (obj.type === "Identifier" && obj.name === "Bun" && staticPropertyName(callee) === "file") {
    return unwrapped;
  }
  return null;
}

function isReceiverFromLoopTarget(
  receiver: ESTree.Node,
  loopItemVars: ReadonlySet<string>,
  loopIndexVars: ReadonlySet<string>,
  visitorKeys: Readonly<Record<string, readonly string[]>>,
): boolean {
  let current = unwrapExpression(receiver);
  while (true) {
    if (current.type === "Identifier") {
      return loopItemVars.has(current.name);
    }
    if (current.type === "MemberExpression") {
      if (current.computed) {
        const propIds = new Set<string>();
        collectReferencedIdentifiers(current.property, visitorKeys, propIds);
        for (const id of propIds) {
          if (loopIndexVars.has(id) || loopItemVars.has(id)) return true;
        }
      }
      current = unwrapExpression(current.object);
      continue;
    }
    return false;
  }
}

function isFsPromisesReceiver(receiver: ESTree.Node, bindings: FileFsBindings): boolean {
  const unwrapped = unwrapExpression(receiver);
  if (unwrapped.type === "Identifier") {
    return bindings.promiseNamespaces.has(unwrapped.name) || KNOWN_FS_RECEIVERS.has(unwrapped.name);
  }
  if (unwrapped.type === "MemberExpression" && staticPropertyName(unwrapped) === "promises") {
    const base = unwrapExpression(unwrapped.object);
    if (base.type === "Identifier") {
      return bindings.fsNamespaces.has(base.name) || KNOWN_FS_RECEIVERS.has(base.name);
    }
  }
  return false;
}

function classifyAwaitedCall(
  awaitNode: ESTree.AwaitExpression,
  bindings: FileFsBindings,
  loopItemVars: ReadonlySet<string>,
  loopIndexVars: ReadonlySet<string>,
  bunFileVarArgs: ReadonlyMap<string, readonly ESTree.Node[]>,
  visitorKeys: Readonly<Record<string, readonly string[]>>,
): FlaggedOperation | null {
  const target = unwrapPromiseCombinators(awaitNode.argument);
  if (target.type !== "CallExpression") return null;

  const callee = unwrapExpression(target.callee);

  // Bare calls: fetch(...), readFile(...), aliased fs/promises imports
  if (callee.type === "Identifier") {
    const name = callee.name;
    if (name === "fetch") {
      return {
        messageId: "independentIoAwaitInLoop",
        operation: "fetch()",
        argNodes: target.arguments,
      };
    }
    const canonicalFs =
      bindings.namedMethods.get(name) ?? (FS_ASYNC_METHODS.has(name) ? name : undefined);
    if (canonicalFs !== undefined) {
      return {
        messageId: "independentIoAwaitInLoop",
        operation: `${canonicalFs}()`,
        argNodes: target.arguments,
      };
    }
    return null;
  }

  if (callee.type !== "MemberExpression") return null;
  const method = staticPropertyName(callee);
  if (method === null) return null;
  const receiver = unwrapExpression(callee.object);

  // globalThis.fetch(...) / window.fetch(...)
  if (
    method === "fetch" &&
    receiver.type === "Identifier" &&
    (receiver.name === "globalThis" || receiver.name === "window")
  ) {
    return {
      messageId: "independentIoAwaitInLoop",
      operation: `${receiver.name}.fetch()`,
      argNodes: target.arguments,
    };
  }

  // Bun.write(...)
  if (method === "write" && receiver.type === "Identifier" && receiver.name === "Bun") {
    return {
      messageId: "independentIoAwaitInLoop",
      operation: "Bun.write()",
      argNodes: target.arguments,
    };
  }

  // Bun.file(...).text() / .json() / .bytes() / .arrayBuffer() / .exists()
  if (BUN_FILE_READ_METHODS.has(method)) {
    const inlineBunFile = isBunFileCall(receiver);
    if (inlineBunFile !== null) {
      return {
        messageId: "independentIoAwaitInLoop",
        operation: `Bun.file().${method}()`,
        argNodes: [...inlineBunFile.arguments, ...target.arguments],
      };
    }
    if (receiver.type === "Identifier") {
      const trackedArgs = bunFileVarArgs.get(receiver.name);
      if (trackedArgs !== undefined) {
        return {
          messageId: "independentIoAwaitInLoop",
          operation: `Bun.file().${method}()`,
          argNodes: [...trackedArgs, ...target.arguments],
        };
      }
    }
  }

  // fs.readFile(...), fsp.stat(...), fsPromises.unlink(...), fs.promises.readFile(...)
  if (FS_ASYNC_METHODS.has(method) && isFsPromisesReceiver(receiver, bindings)) {
    return {
      messageId: "independentIoAwaitInLoop",
      operation: `fs.${method}()`,
      argNodes: target.arguments,
    };
  }

  // Independent lifecycle/cleanup fan-out: client.close(), clients[i].disconnect(), etc.
  if (
    LIFECYCLE_CLEANUP_METHODS.has(method) &&
    isReceiverFromLoopTarget(receiver, loopItemVars, loopIndexVars, visitorKeys)
  ) {
    return {
      messageId: "independentCleanupAwaitInLoop",
      operation: `.${method}()`,
      argNodes: target.arguments,
    };
  }

  return null;
}

function collectDynamicFsImport(
  declarator: ESTree.VariableDeclarator,
  bindings: FileFsBindings,
): void {
  if (declarator.init === null) return;
  const init = unwrapExpression(declarator.init);
  const importExpr = init.type === "AwaitExpression" ? unwrapExpression(init.argument) : init;
  if (importExpr.type !== "ImportExpression") return;
  const source = unwrapExpression(importExpr.source);
  if (source.type !== "Literal" || typeof source.value !== "string") return;

  if (FS_PROMISES_MODULES.has(source.value)) {
    if (declarator.id.type === "Identifier") {
      bindings.promiseNamespaces.add(declarator.id.name);
    } else if (declarator.id.type === "ObjectPattern") {
      for (const prop of declarator.id.properties) {
        if (prop.type !== "Property") continue;
        const importedName =
          !prop.computed && prop.key.type === "Identifier"
            ? prop.key.name
            : prop.key.type === "Literal" && typeof prop.key.value === "string"
              ? prop.key.value
              : null;
        if (
          importedName !== null &&
          FS_ASYNC_METHODS.has(importedName) &&
          prop.value.type === "Identifier"
        ) {
          bindings.namedMethods.set(prop.value.name, importedName);
        }
      }
    }
  } else if (FS_MODULES.has(source.value) && declarator.id.type === "Identifier") {
    bindings.fsNamespaces.add(declarator.id.name);
  }
}

function collectStaticFsImports(program: ESTree.Program, bindings: FileFsBindings): void {
  for (const stmt of program.body) {
    if (stmt.type !== "ImportDeclaration") continue;
    const mod = stmt.source.value;
    if (FS_PROMISES_MODULES.has(mod)) {
      for (const spec of stmt.specifiers) {
        if (spec.type === "ImportSpecifier") {
          const importedName =
            spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
          if (FS_ASYNC_METHODS.has(importedName)) {
            bindings.namedMethods.set(spec.local.name, importedName);
          }
        } else if (
          spec.type === "ImportNamespaceSpecifier" ||
          spec.type === "ImportDefaultSpecifier"
        ) {
          bindings.promiseNamespaces.add(spec.local.name);
        }
      }
    } else if (FS_MODULES.has(mod)) {
      for (const spec of stmt.specifiers) {
        if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
          bindings.fsNamespaces.add(spec.local.name);
        } else if (spec.type === "ImportSpecifier") {
          const importedName =
            spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
          if (importedName === "promises") {
            bindings.promiseNamespaces.add(spec.local.name);
          }
        }
      }
    }
  }
}

function findDirectAssignmentLhs(
  awaitNode: ESTree.AwaitExpression,
  loopBody: ESTree.Statement,
): Set<string> {
  const assigned = new Set<string>();
  let current: ESTree.Node | null = awaitNode.parent;
  while (current !== null && current !== loopBody) {
    if (NON_DESCENDING_NODE_TYPES.has(current.type)) break;
    if (current.type === "AssignmentExpression") {
      collectPatternIdentifiers(current.left, assigned);
      break;
    }
    if (current.type === "ExpressionStatement" || current.type === "VariableDeclarator") {
      break;
    }
    current = current.parent;
  }
  return assigned;
}

function inspectLoop(
  loop: ESTree.ForOfStatement | ESTree.ForStatement,
  sourceCode: SourceCode,
  bindings: FileFsBindings,
  report: (node: ESTree.AwaitExpression, op: FlaggedOperation) => void,
): void {
  // `for await (const item of stream)` consumes an async iterator sequentially.
  if (loop.type === "ForOfStatement" && loop.await) return;

  const visitorKeys = sourceCode.visitorKeys;
  const loopItemVars = new Set<string>();
  const loopIndexVars = new Set<string>();
  const loopDeclaredVars = new Set<string>();

  if (loop.type === "ForOfStatement") {
    if (loop.left.type === "VariableDeclaration") {
      for (const decl of loop.left.declarations) {
        collectPatternIdentifiers(decl.id, loopItemVars);
        collectPatternIdentifiers(decl.id, loopDeclaredVars);
      }
    } else {
      collectPatternIdentifiers(loop.left, loopItemVars);
    }
  } else {
    if (loop.init !== null) {
      if (loop.init.type === "VariableDeclaration") {
        for (const decl of loop.init.declarations) {
          collectPatternIdentifiers(decl.id, loopIndexVars);
          collectPatternIdentifiers(decl.id, loopDeclaredVars);
        }
      } else if (loop.init.type === "AssignmentExpression") {
        collectPatternIdentifiers(loop.init.left, loopIndexVars);
      }
    }
    if (loop.update !== null) {
      if (loop.update.type === "UpdateExpression" && loop.update.argument.type === "Identifier") {
        loopIndexVars.add(loop.update.argument.name);
      } else if (loop.update.type === "AssignmentExpression") {
        collectPatternIdentifiers(loop.update.left, loopIndexVars);
      }
    }
  }

  let skipLoop = false;
  let switchDepth = 0;
  let tryDepth = 0;

  const loopBodyAssignedVars = new Set<string>();
  const bunFileVarArgs = new Map<string, readonly ESTree.Node[]>();
  const awaits: ESTree.AwaitExpression[] = [];

  function walkDirect(node: ESTree.Node): void {
    if (skipLoop) return;

    if (NON_DESCENDING_NODE_TYPES.has(node.type)) return;

    switch (node.type) {
      case "ReturnStatement":
        skipLoop = true;
        return;
      case "BreakStatement":
        if (node.label !== null || switchDepth === 0) {
          skipLoop = true;
        }
        return;
      case "ContinueStatement":
        if (tryDepth > 0) {
          skipLoop = true;
        }
        return;
      case "SwitchStatement": {
        walkDirect(node.discriminant);
        switchDepth += 1;
        for (const switchCase of node.cases) {
          if (switchCase.test !== null) walkDirect(switchCase.test);
          for (const stmt of switchCase.consequent) walkDirect(stmt);
        }
        switchDepth -= 1;
        return;
      }
      case "TryStatement": {
        tryDepth += 1;
        walkDirect(node.block);
        if (node.handler !== null) {
          if (node.handler.param !== null) {
            collectPatternIdentifiers(node.handler.param, loopDeclaredVars);
          }
          walkDirect(node.handler.body);
        }
        if (node.finalizer !== null) {
          walkDirect(node.finalizer);
        }
        tryDepth -= 1;
        return;
      }
      case "VariableDeclarator": {
        collectPatternIdentifiers(node.id, loopDeclaredVars);
        if (node.init !== null) {
          const bunFile = isBunFileCall(node.init);
          if (bunFile !== null && node.id.type === "Identifier") {
            bunFileVarArgs.set(node.id.name, bunFile.arguments);
          } else if (
            isReceiverFromLoopTarget(node.init, loopItemVars, loopIndexVars, visitorKeys)
          ) {
            collectPatternIdentifiers(node.id, loopItemVars);
          }
          walkDirect(node.init);
        }
        return;
      }
      case "AssignmentExpression": {
        collectPatternIdentifiers(node.left, loopBodyAssignedVars);
        walkDirect(node.left);
        walkDirect(node.right);
        return;
      }
      case "UpdateExpression": {
        if (node.argument.type === "Identifier") {
          loopBodyAssignedVars.add(node.argument.name);
        }
        walkDirect(node.argument);
        return;
      }
      case "CallExpression": {
        if (tryDepth > 0) {
          const name = getCallMethodName(node);
          if (name !== null && RETRY_DELAY_HELPERS.has(name)) {
            skipLoop = true;
            return;
          }
        }
        break;
      }
      case "AwaitExpression": {
        if (isAwaitedWaitHelper(node, visitorKeys)) {
          skipLoop = true;
          return;
        }
        awaits.push(node);
        break;
      }
      default:
        break;
    }

    const keys = visitorKeys[node.type];
    if (keys === undefined) return;
    for (const key of keys) {
      if (skipLoop) return;
      const child: unknown = Reflect.get(node, key);
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isAstNode(item)) walkDirect(item);
        }
      } else if (isAstNode(child)) {
        walkDirect(child);
      }
    }
  }

  walkDirect(loop.body);

  if (skipLoop || awaits.length === 0) return;

  // Variables declared outside the loop body that are mutated inside the loop body.
  const loopCarriedVars = new Set<string>();
  for (const name of loopBodyAssignedVars) {
    if (!loopDeclaredVars.has(name) && !loopItemVars.has(name) && !loopIndexVars.has(name)) {
      loopCarriedVars.add(name);
    }
  }

  for (const awaitNode of awaits) {
    const classified = classifyAwaitedCall(
      awaitNode,
      bindings,
      loopItemVars,
      loopIndexVars,
      bunFileVarArgs,
      visitorKeys,
    );
    if (classified === null) continue;

    const directLhsVars = findDirectAssignmentLhs(awaitNode, loop.body);
    if (classified.argNodes.length > 0 && (loopCarriedVars.size > 0 || directLhsVars.size > 0)) {
      const argRefs = new Set<string>();
      for (const arg of classified.argNodes) {
        collectReferencedIdentifiers(arg, visitorKeys, argRefs);
      }
      let hasLoopCarriedDep = false;
      for (const ref of argRefs) {
        if (loopCarriedVars.has(ref) || directLhsVars.has(ref)) {
          hasLoopCarriedDep = true;
          break;
        }
      }
      if (hasLoopCarriedDep) continue;
    }

    report(awaitNode, classified);
  }
}

/**
 * Flags independent filesystem, HTTP fetch, and lifecycle cleanup awaits inside `for` / `for..of` loops
 * while ignoring sequential automation, retry, polling, early-exit, and loop-carried accumulator patterns.
 */
export const noIndependentAwaitInLoopRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow awaiting independent filesystem, HTTP fetch, or lifecycle cleanup calls sequentially inside `for` / `for..of` loops.",
    },
    messages: {
      independentIoAwaitInLoop:
        "Independent `{{operation}}` awaited inside a loop serializes I/O across iterations. Batch independent calls with `Promise.all` or `Promise.allSettled`.",
      independentCleanupAwaitInLoop:
        "Independent cleanup `{{operation}}` awaited inside a loop serializes teardown across iterations. Fan out cleanup with `Promise.allSettled` or `Promise.all`.",
    },
  },
  create(context) {
    if (shouldSkipFile(context.filename)) return {};

    const bindings: FileFsBindings = {
      namedMethods: new Map(),
      promiseNamespaces: new Set(),
      fsNamespaces: new Set(),
    };

    const report = (node: ESTree.AwaitExpression, op: FlaggedOperation): void => {
      context.report({
        node,
        messageId: op.messageId,
        data: { operation: op.operation },
      });
    };

    return {
      Program(node) {
        collectStaticFsImports(node, bindings);
      },
      VariableDeclarator(node) {
        collectDynamicFsImport(node, bindings);
      },
      ForOfStatement(node) {
        inspectLoop(node, context.sourceCode, bindings, report);
      },
      ForStatement(node) {
        inspectLoop(node, context.sourceCode, bindings, report);
      },
    };
  },
});
