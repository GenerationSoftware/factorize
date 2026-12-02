import { attach } from "./client.ts";
import { text } from "node:stream/consumers";

const [origin, integration, path] = process.argv.slice(2);
try {
  const session = await attach(origin!, JSON.parse(await text(process.stdin)));
  try {
    const result = await session.request({integration:integration!, method:"GET", path:path!});
    console.log("Upstream status", result.status);
  } finally {
    await session.close();
  }
} catch {
  console.error("Workload example failed");
  process.exitCode = 1;
}
