import { loadDotenvFiles, parseConfig } from '../config/env.js';
import { embedWithLocalTransformers } from '../embeddings/provider.js';

async function main(): Promise<void> {
  loadDotenvFiles();
  const config = parseConfig();

  if (config.embeddingProvider === 'cloudflare') {
    console.log('EMBEDDING_PROVIDER=cloudflare; skipping local model precache.');
    return;
  }

  const t0 = performance.now();
  await embedWithLocalTransformers(['DocuLens model warmup check.'], {
    model: config.embeddingModel,
    dtype: 'q8',
  });
  const elapsed = (performance.now() - t0).toFixed(0);
  console.log(`Precached ${config.embeddingModel} (q8) in ${elapsed}ms.`);
}

main().catch((err) => {
  console.error('Failed to precache embedding model:', err);
  process.exit(1);
});
