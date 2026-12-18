import { AgentRuntime } from './AgentRuntime';
import { AgentServer } from './AgentServer';
import { loadConfig } from './config';

const config = loadConfig();
const runtime = new AgentRuntime(config);
const server = new AgentServer(config, runtime);

await server.listen();

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await server.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
