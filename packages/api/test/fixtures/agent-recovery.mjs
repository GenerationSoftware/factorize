import {appendFileSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {BACKGROUND_CONTEXT as context} from "@earendil-works/chord/context";
import {createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall} from "@earendil-works/pi-ai";
import {createRegistry, Harness} from "@earendil-works/pi-durable";
import {openNodeSqliteStorage} from "@earendil-works/pi-durable/storage/sqlite/node";
import {obj} from "@earendil-works/pi-schema";

const [directory, phase] = process.argv.slice(2);
const path = name => join(directory, name);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const registry = createRegistry();
const tools = ["record_first", "record_second"].map(name => ({
  name,
  description: "Record a fixture entry.",
  parameters: obj({}),
  async execute() {
    appendFileSync(path("effects"), name + "\n");
    if (name === "record_second") process.exit(72); // after the write, before its receipt
    return {output: [{type: "text", text: "Recorded"}]};
  },
}));
registry.install({name: "fixture", tools});
const call = name => fauxAssistantMessage([fauxToolCall(name, {})], {stopReason: "toolUse"});
faux.setResponses(phase === "start"
  ? [call("record_first"), call("record_second")]
  : [fauxAssistantMessage([fauxText("Stopped after the interrupted fixture action.")])]);
const harness = await Harness.open(await openNodeSqliteStorage(path("run.sqlite")), {models, registry}, context);
const model = faux.getModel();
const root = await harness.root(context, {agent: {model: {provider: model.provider, modelId: model.id}}});
if (phase === "start") {
  const submission = await root.submit({type: "input", content: "Record the two fixture entries."}, context);
  writeFileSync(path("submission"), String(submission.id));
  await submission.wait(context);
} else {
  const submission = await harness.submission(Number(readFileSync(path("submission"), "utf8")), context);
  harness.resume();
  const result = await submission.wait(context);
  const entries = await root.entries({}, 50, undefined, context);
  console.log(JSON.stringify({status: result.status, entries}));
}
await harness.close(context);
