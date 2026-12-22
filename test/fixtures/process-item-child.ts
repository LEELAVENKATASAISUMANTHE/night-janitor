// Child process for the pull-the-plug test: processes one item slowly so the parent can kill it mid-step.
import { loadConfig } from "../../src/config.ts";
import { createContext } from "../../src/context.ts";
import { processItem } from "../../src/durable/item-epoch.ts";

const [root, repo, itemId, delayMs] = process.argv.slice(2);
const config = loadConfig({ ...process.env, OMEGA_MODEL: "offline:janitor", TARGET_TEST_CMD: "node --test --test-reporter=tap" }, root);
const ctx = createContext(config, repo, { stepDelayMs: Number(delayMs) });
await processItem(ctx, itemId);
