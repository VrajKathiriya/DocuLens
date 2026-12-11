import { loadDotenvFiles, parseConfig } from './config/env.js';
import { createApp } from './app.js';
import { recoverStuckIngestionJobs } from './ingestion/queue.js';

loadDotenvFiles();
const config = parseConfig();
const app = createApp({ config });

app.listen(config.port, async () => {
  console.log(`DocuLens API listening on port ${config.port} (${config.nodeEnv})`);
  await recoverStuckIngestionJobs(config);
});
