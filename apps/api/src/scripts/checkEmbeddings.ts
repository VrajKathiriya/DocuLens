import { loadDotenvFiles, parseConfig } from '../config/env.js';
import {
  cosineSimilarity,
  embedWithCloudflare,
  embedWithLocalTransformers,
} from '../embeddings/provider.js';

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function logMem(label: string): { rssMb: number; heapUsedMb: number } {
  const m = process.memoryUsage();
  const rssMb = Number((m.rss / (1024 * 1024)).toFixed(1));
  const heapUsedMb = Number((m.heapUsed / (1024 * 1024)).toFixed(1));
  console.log(
    `[mem] ${label}: rss=${mb(m.rss)} heapUsed=${mb(m.heapUsed)} heapTotal=${mb(m.heapTotal)} external=${mb(m.external)}`
  );
  return { rssMb, heapUsedMb };
}

async function main(): Promise<void> {
  loadDotenvFiles();
  const config = parseConfig();

  const samples = [
    'Under clause SLA-CR-99.95, customers receive a 10% service credit when monthly uptime is between 99.90% and 99.95%.',
    'North America Enterprise Q4 revenue reached $7.45M with +28.4% YoY growth.',
    'P0 security incidents require an initial response SLA of 15 minutes led by the CISO and VP Eng.',
    'Early termination of committed GPU-H100-1 reservations before month 12 incurs an early-exit fee equal to 35% of remaining contract value.',
    'API secret keys and database credentials must rotate every 90 days.',
  ];

  // Expand to 20 realistic chunks to simulate a multi-page document ingestion batch
  const batch20 = Array.from({ length: 20 }, (_, i) => samples[i % samples.length]);

  logMem('baseline');

  const t0 = performance.now();
  const localCls = await embedWithLocalTransformers(batch20, {
    model: config.embeddingModel,
    dtype: 'q8',
    pooling: 'cls',
  });
  const localMs = performance.now() - t0;
  const afterLocal = logMem('after local q8 (20 chunks)');
  console.log(
    `Local q8 (cls): count=${localCls.length}, dim=${localCls[0]?.length}, elapsed=${localMs.toFixed(0)}ms`
  );

  // Also test warm inference latency (model already loaded)
  const tWarm = performance.now();
  const warmVecs = await embedWithLocalTransformers(samples, {
    model: config.embeddingModel,
    dtype: 'q8',
    pooling: 'cls',
  });
  const warmMs = performance.now() - tWarm;
  const afterWarm = logMem('after warm 5-chunk call');
  console.log(`Local q8 warm (5 chunks): elapsed=${warmMs.toFixed(0)}ms, peakRss=${Math.max(afterLocal.rssMb, afterWarm.rssMb)} MB`);

  if (config.cloudflareAccountId && config.cloudflareApiToken) {
    const tCf = performance.now();
    const cfVecs = await embedWithCloudflare(samples, config);
    const cfMs = performance.now() - tCf;

    const meanVecs = await embedWithLocalTransformers(samples, {
      model: config.embeddingModel,
      dtype: 'q8',
      pooling: 'mean',
    });

    const clsSims = samples.map((_, idx) => cosineSimilarity(warmVecs[idx], cfVecs[idx]));
    const meanSims = samples.map((_, idx) => cosineSimilarity(meanVecs[idx], cfVecs[idx]));
    const avgCls = clsSims.reduce((a, b) => a + b, 0) / clsSims.length;
    const avgMean = meanSims.reduce((a, b) => a + b, 0) / meanSims.length;

    console.log(`Cloudflare Workers AI (${config.cloudflareEmbeddingModel}): dim=${cfVecs[0]?.length}, elapsed=${cfMs.toFixed(0)}ms`);
    console.log(`Cosine similarity local(q8, cls) vs Cloudflare: avg=${avgCls.toFixed(4)} min=${Math.min(...clsSims).toFixed(4)}`);
    console.log(`Cosine similarity local(q8, mean) vs Cloudflare: avg=${avgMean.toFixed(4)} min=${Math.min(...meanSims).toFixed(4)}`);
  } else {
    console.log('Cloudflare credentials missing; skipping CF comparison.');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
