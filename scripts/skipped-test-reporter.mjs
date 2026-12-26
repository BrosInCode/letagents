import path from "node:path";

// A node:test reporter. It prints one line for each test that did not really
// run: skipped, marked todo, or a file that holds no test. `node --test` exits
// 0 for all three. scripts/run-remaining-server-tests.mjs fails on any line.
export default async function* skippedTestReporter(events) {
  for await (const { type, data } of events) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    const file = data.file ? path.relative(process.cwd(), data.file) : "unknown file";
    const skipped = data.skip !== undefined && data.skip !== false;
    const todo = data.todo !== undefined && data.todo !== false;
    // Node reports a file without tests as one test named after the file.
    const empty = data.nesting === 0 && data.file && path.resolve(data.name) === data.file;
    if (skipped || todo) {
      const reason = skipped ? data.skip : data.todo;
      yield `${file}: "${data.name}" ${skipped ? "was skipped" : "is marked todo"}${typeof reason === "string" && reason ? ` (${reason})` : ""}\n`;
    } else if (empty && type === "test:pass") {
      yield `${file}: the file ran no test\n`;
    }
  }
}
