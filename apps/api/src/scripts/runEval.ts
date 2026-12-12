import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createApp } from '../app.js';
import { loadDotenvFiles, parseConfig } from '../config/env.js';
import { IngestionQueue } from '../ingestion/queue.js';
import {
  createAnonSupabaseClient,
  createServiceRoleClient,
} from '../lib/supabase.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EVAL_PATH = path.resolve(__dirname, '../../eval/questions.json');
const DEMO_PDF_DIR = path.resolve(__dirname, '../../../../fixtures/pdfs');

interface EvalQuestion {
  id: string;
  category: string;
  question: string;
  expectAbstain: boolean;
  expectedPatterns: Array<string | string[]>;
  forbiddenPatterns?: string[];
  expectedDoc?: string;
}

async function buildTextPdf(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  let y = 720;
  for (const line of lines) {
    page.drawText(line, { x: 48, y, size: 11, font });
    y -= 18;
  }
  return doc.save();
}

async function main(): Promise<void> {
  loadDotenvFiles();
  // Raise chat limit during automated evaluation so 20 sequential queries don't self-throttle
  const config = parseConfig({
    ...process.env,
    RATE_LIMIT_CHAT_MAX: '60',
    RATE_LIMIT_UPLOAD_MAX: '30',
  });

  const questions = JSON.parse(
    await fs.readFile(EVAL_PATH, 'utf8')
  ) as EvalQuestion[];

  const queue = new IngestionQueue(config);
  const app = createApp({ config, ingestionQueue: queue });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to start eval server');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const anon = createAnonSupabaseClient(config);
  const admin = createServiceRoleClient(config);
  let userId: string | null = null;

  try {
    const email = `eval.runner.${Date.now()}@example.com`;
    const { data: s, error: sErr } = await anon.auth.signUp({
      email,
      password: 'TestPassword!2026',
    });
    if (sErr || !s.user || !s.session) {
      throw new Error(`Eval user signup failed: ${sErr?.message}`);
    }
    userId = s.user.id;
    const token = s.session.access_token;

    // 1. Upload all 3 demo PDFs
    const demoFiles = [
      '01_acme_cloud_sla_pricing.pdf',
      '02_q4_financial_ledger_report.pdf',
      '03_employee_security_handbook.pdf',
    ];
    for (const fname of demoFiles) {
      const bytes = await fs.readFile(path.join(DEMO_PDF_DIR, fname));
      const form = new FormData();
      form.append(
        'file',
        new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }),
        fname
      );
      const up = await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      assert.equal(up.status, 202);
    }

    // 2. Upload versioned policy v1 then replace atomically with v2
    const v1Bytes = await buildTextPdf([
      'Remote Equipment Policy v1',
      'Clause VER-OLD-111: Maximum remote stipend is $400 per quarter.',
    ]);
    const formV1 = new FormData();
    formV1.append(
      'file',
      new Blob([new Uint8Array(v1Bytes)], { type: 'application/pdf' }),
      'eval_versioned_policy.pdf'
    );
    const upV1 = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formV1,
    });
    assert.equal(upV1.status, 202);
    const v1Json = (await upV1.json()) as { document: { id: string } };
    const versionedDocId = v1Json.document.id;
    await queue.onIdle();

    const v2Bytes = await buildTextPdf([
      'Remote Equipment Policy v2',
      'Clause VER-NEW-222: Maximum remote stipend is $950 per quarter.',
    ]);
    const formV2 = new FormData();
    formV2.append('mode', 'replace');
    formV2.append('replaceDocumentId', versionedDocId);
    formV2.append(
      'file',
      new Blob([new Uint8Array(v2Bytes)], { type: 'application/pdf' }),
      'eval_versioned_policy.pdf'
    );
    const upV2 = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formV2,
    });
    assert.equal(upV2.status, 202);
    await queue.onIdle();

    console.log(
      `Ingested 4 evaluation documents (including v1->v2 replacement). Running ${questions.length} questions (minVectorSim=${config.retrieval.minVectorSimilarity})...\n`
    );

    let passed = 0;
    const failures: string[] = [];

    for (const q of questions) {
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ question: q.question }),
      });
      const body = (await res.json()) as {
        assistantMessage?: {
          content: string;
          citations: Array<{ documentTitle: string; versionNo: number; pageStart: number }>;
        };
        meta?: {
          abstained: boolean;
          gatedBeforeLlm: boolean;
          provider: string | null;
        };
        error?: string;
      };

      if (res.status !== 200 || !body.assistantMessage || !body.meta) {
        failures.push(`${q.id}: HTTP ${res.status} (${body.error})`);
        console.log(`[FAIL] ${q.id} (${q.category}) -> HTTP ${res.status}: ${body.error}`);
        continue;
      }

      const answer = body.assistantMessage.content;
      const normalizedAnswer = answer
        .replace(/[\u2010-\u2015\u2212]/g, '-')
        .replace(/\s+/g, ' ')
        .toLowerCase();
      const citations = body.assistantMessage.citations;
      const abstained = body.meta.abstained;
      let ok = abstained === q.expectAbstain;

      if (ok && !q.expectAbstain) {
        if (citations.length === 0) ok = false;
        for (const pat of q.expectedPatterns) {
          const alternatives = Array.isArray(pat) ? pat : [pat];
          const matched = alternatives.some((alt) =>
            normalizedAnswer.includes(alt.toLowerCase())
          );
          if (!matched) {
            ok = false;
          }
        }
        if (q.expectedDoc && !citations.some((c) => c.documentTitle === q.expectedDoc)) {
          ok = false;
        }
      }

      for (const bad of q.forbiddenPatterns ?? []) {
        if (normalizedAnswer.includes(bad.toLowerCase())) {
          ok = false;
        }
      }

      const label = ok ? 'PASS' : 'FAIL';
      if (ok) passed += 1;
      else failures.push(`${q.id}: got abstained=${abstained}, answer="${answer}"`);

      console.log(
        `[${label}] ${q.id} (${q.category}) | abstain=${abstained} (preLLM=${body.meta.gatedBeforeLlm}) | cites=${citations.length} | ${answer.slice(0, 100)}`
      );

      // Gentle 1.5s spacing between LLM calls to stay comfortably under Groq free RPM/TPM limits
      if (!body.meta.gatedBeforeLlm) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }

    console.log(`\nEvaluation summary: ${passed}/${questions.length} passed.`);
    if (failures.length > 0) {
      console.error('Failures:\n' + failures.join('\n'));
      process.exitCode = 1;
    }
  } finally {
    if (userId) {
      const { data: vers } = await admin
        .from('document_versions')
        .select('storage_path')
        .eq('user_id', userId);
      const paths = (vers ?? []).map((v) => v.storage_path as string).filter(Boolean);
      if (paths.length > 0) await admin.storage.from('documents').remove(paths);
      await admin.from('conversations').delete().eq('user_id', userId);
      await admin.from('documents').delete().eq('user_id', userId);
      await admin.auth.admin.deleteUser(userId);
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
