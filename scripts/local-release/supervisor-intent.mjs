// Run in a short-lived process because the server's legacy marker protocol
// derives its instance paths from PAPERCLIP_INSTANCE_ID.
import { createRequire } from "node:module";

const { tsImport } = createRequire(new URL("../../server/package.json", import.meta.url))("tsx/esm/api");
const { writeHotRestartIntent, removeHotRestartIntent } =
  await tsImport("../../server/src/services/hot-restart.ts", import.meta.url);
const [operation, encoded] = process.argv.slice(2);
const intent = JSON.parse(encoded);
if (operation === "write") {
  await writeHotRestartIntent({ ...intent, requestedAt: new Date(intent.requestedAt) });
} else if (operation === "cancel") {
  await removeHotRestartIntent(undefined, intent);
} else {
  throw new Error("Unknown handoff operation");
}
