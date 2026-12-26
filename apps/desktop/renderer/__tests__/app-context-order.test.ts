import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "@vue/compiler-sfc";
import ts from "typescript";
import { mountApp } from "./mount-app";

// App.vue fills one shared context in order: each composable reads the names it
// needs at once from the context, and later names only through `app.` inside
// functions that run after setup. These checks keep that order honest, because
// the context type itself does not encode it.

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const composablesRoot = `${sourceRoot}composables/app/`;

function exportedComposables(): Map<string, { reads: string[]; returns: string[] }> {
  const result = new Map<string, { reads: string[]; returns: string[] }>();
  for (const name of readdirSync(composablesRoot).filter((file) => file.endsWith(".ts"))) {
    const file = ts.createSourceFile(name, readFileSync(`${composablesRoot}${name}`, "utf8"), ts.ScriptTarget.Latest, true);
    for (const statement of file.statements) {
      if (!ts.isFunctionDeclaration(statement) || !statement.name || !statement.body) continue;
      const reads: string[] = [];
      const returns: string[] = [];
      for (const inner of statement.body.statements) {
        // `const { a, b } = context as AppContextOf<...>` (or `= app`): names read at once.
        if (ts.isVariableStatement(inner)) {
          const declaration = inner.declarationList.declarations[0]!;
          const initializer = declaration.initializer;
          const fromContext = initializer && (
            (ts.isAsExpression(initializer) && initializer.expression.getText(file) === "context")
            || (ts.isIdentifier(initializer) && initializer.text === "app"));
          if (fromContext && ts.isObjectBindingPattern(declaration.name)) {
            for (const element of declaration.name.elements) reads.push((element.propertyName ?? element.name).getText(file));
          }
        }
        if (ts.isReturnStatement(inner) && inner.expression && ts.isObjectLiteralExpression(inner.expression)) {
          for (const property of inner.expression.properties) if (property.name) returns.push(property.name.getText(file));
        }
      }
      result.set(statement.name.text, { reads, returns });
    }
  }
  return result;
}

test("each App.vue composable reads at once only names that earlier composables published", () => {
  const script = parse(readFileSync(`${sourceRoot}App.vue`, "utf8")).descriptor.scriptSetup!.content;
  const calls = [...script.matchAll(/Object\.assign\(app, (useApp\w+)\(/g)].map((match) => match[1]!);
  const composables = exportedComposables();
  assert.ok(calls.length > 10, "App.vue fills the context from its composables");
  const published = new Set<string>();
  for (const call of calls) {
    const composable = composables.get(call);
    assert.ok(composable, `${call} is defined in composables/app/`);
    for (const name of composable.reads) {
      assert.ok(published.has(name), `${call} reads ${name} before any earlier composable published it`);
    }
    for (const name of composable.returns) published.add(name);
  }
});

test("App.vue mounts and unmounts with a stub desktop bridge without an error", async () => {
  const mounted = await mountApp();
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(mounted.errors, [], "setup and mount finish without an error");
    assert.ok(mounted.calls.includes("room.getNeedsYou") && mounted.calls.includes("auth.getStatus"), "the mounted app talks to the bridge");
    mounted.unmount();
    assert.deepEqual(mounted.errors, [], "unmount finishes without an error");
  } finally {
    await mounted.close();
  }
});
