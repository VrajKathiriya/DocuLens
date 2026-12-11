import assert from 'node:assert/strict';
import http from 'node:http';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createApp } from '../app.js';
import { loadDotenvFiles, parseConfig } from '../config/env.js';
import { IngestionQueue } from '../ingestion/queue.js';
import {
  createAnonSupabaseClient,
  createServiceRoleClient,
  createUserSupabaseClient,
} from '../lib/supabase.js';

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
  const config = parseConfig();
  const queue = new IngestionQueue(config);
  const app = createApp({ config, ingestionQueue: queue });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to start test server');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const admin = createServiceRoleClient(config);
  const signupA = createAnonSupabaseClient(config);
  const signupB = createAnonSupabaseClient(config);
  const ts = Date.now();
  let userAId: string | null = null;
  let userBId: string | null = null;

  try {
    // 1. Create two isolated test users
    const resA = await signupA.auth.signUp({
      email: `phase5.a.${ts}@example.com`,
      password: 'TestPassword!2026',
    });
    const resB = await signupB.auth.signUp({
      email: `phase5.b.${ts}@example.com`,
      password: 'TestPassword!2026',
    });
    if (!resA.data.user || !resA.data.session || !resB.data.user || !resB.data.session) {
      throw new Error('Failed to create test users');
    }
    userAId = resA.data.user.id;
    userBId = resB.data.user.id;
    const tokenA = resA.data.session.access_token;
    const tokenB = resB.data.session.access_token;
    const clientA = createUserSupabaseClient(config, tokenA);
    const clientB = createUserSupabaseClient(config, tokenB);
    console.log('1. Two test accounts created');

    // 2. User A uploads v1 policy PDF and a second kept PDF
    const v1Bytes = await buildTextPdf([
      'Acme Enterprise Policy Manual (Version 1)',
      'Clause ALPHA-V1-TOKEN-991: The initial retention lock is 45 days for cold archives.',
    ]);
    const keepBytes = await buildTextPdf([
      'Acme Support Escalation Addendum',
      'Support Hotline Code: HELIOS-DESK-404 operates 24 hours per day.',
    ]);

    const uploadPdf = async (
      token: string,
      bytes: Uint8Array,
      filename: string,
      extra?: Record<string, string>
    ) => {
      const form = new FormData();
      if (extra) {
        for (const [k, v] of Object.entries(extra)) {
          form.append(k, v);
        }
      }
      form.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), filename);
      const r = await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };

    const upA1 = await uploadPdf(tokenA, v1Bytes, 'policy.pdf');
    assert.equal(upA1.status, 202);
    const docAId = (upA1.body.document as { id: string }).id;

    const upKeep = await uploadPdf(tokenA, keepBytes, 'support.pdf');
    assert.equal(upKeep.status, 202);
    const docKeepId = (upKeep.body.document as { id: string }).id;

    await queue.onIdle();
    console.log('2. User A documents ingested and active');

    // 3. User A creates a 2-turn conversation: Turn 1 cites policy.pdf, Turn 2 cites support.pdf
    const turn1 = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: 'What is the retention lock in Clause ALPHA-V1-TOKEN-991?',
      }),
    }).then((r) => r.json());
    assert.equal(turn1.meta.abstained, false);
    assert.match(turn1.assistantMessage.content, /45 days/);
    const convAId = turn1.conversation.id as string;

    const turn2 = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId: convAId,
        documentId: docKeepId,
        question: 'What is the support hotline code in the addendum?',
      }),
    }).then((r) => r.json());
    assert.equal(turn2.meta.abstained, false);
    assert.match(turn2.assistantMessage.content, /HELIOS-DESK-404/);
    console.log('3. User A 2-turn chat grounded & persisted');

    // 4. TWO-ACCOUNT ISOLATION CHECKS: User B cannot read, search, cite, replace, or delete User A's data
    const bList = await fetch(`${baseUrl}/api/documents`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    }).then((r) => r.json());
    assert.equal(bList.documents.length, 0);

    const bGetDoc = await fetch(`${baseUrl}/api/documents/${docAId}`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(bGetDoc.status, 404);

    const bGetSource = await fetch(
      `${baseUrl}/api/documents/${docAId}/source?pageStart=1&pageEnd=1`,
      { headers: { Authorization: `Bearer ${tokenB}` } }
    );
    assert.equal(bGetSource.status, 404);

    const bReplace = await uploadPdf(tokenB, v1Bytes, 'policy.pdf', {
      mode: 'replace',
      replaceDocumentId: docAId,
    });
    assert.equal(bReplace.status, 404);

    const bDelete = await fetch(`${baseUrl}/api/documents/${docAId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(bDelete.status, 404);

    const bConvs = await fetch(`${baseUrl}/api/conversations`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    }).then((r) => r.json());
    assert.equal(bConvs.conversations.length, 0);

    const bGetConv = await fetch(`${baseUrl}/api/conversations/${convAId}`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(bGetConv.status, 404);

    const bScopedChat = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: docAId,
        question: 'What is Clause ALPHA-V1-TOKEN-991?',
      }),
    });
    assert.equal(bScopedChat.status, 404);

    const bGlobalChat = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: 'What is Clause ALPHA-V1-TOKEN-991?',
      }),
    }).then((r) => r.json());
    assert.equal(bGlobalChat.meta.abstained, true);

    const { data: aVers } = await admin
      .from('document_versions')
      .select('id, storage_path')
      .eq('document_id', docAId);
    const v1StoragePath = aVers![0].storage_path as string;
    const { error: bStorageErr } = await clientB.storage
      .from('documents')
      .download(v1StoragePath);
    assert.ok(bStorageErr, 'Expected User B storage download to fail');
    console.log('4. Two-account isolation passed across all endpoints & Storage');

    // 5. IDENTICAL HASH SKIP + FAILED REPLACE PRESERVES v1 + SUCCESSFUL REPLACE PURGES v1
    const dupUpload = await uploadPdf(tokenA, v1Bytes, 'policy.pdf');
    assert.equal(dupUpload.status, 200);
    assert.equal(dupUpload.body.skipped, true);

    const blankPdf = await PDFDocument.create();
    blankPdf.addPage([612, 792]);
    const blankBytes = await blankPdf.save();

    const failedReplace = await uploadPdf(tokenA, blankBytes, 'policy.pdf', {
      mode: 'replace',
      replaceDocumentId: docAId,
    });
    assert.equal(failedReplace.status, 202);
    await queue.onIdle();

    const afterFailedReplace = await fetch(`${baseUrl}/api/documents/${docAId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    }).then((r) => r.json());
    assert.equal(afterFailedReplace.document.activeVersion.versionNo, 1);
    assert.equal(afterFailedReplace.document.latestVersion.versionNo, 2);
    assert.equal(afterFailedReplace.document.latestVersion.status, 'failed');

    const v3Bytes = await buildTextPdf([
      'Acme Enterprise Policy Manual (Version 3)',
      'Clause BETA-V3-TOKEN-774: The retention lock is updated to 90 days for cold archives.',
    ]);
    const validReplace = await uploadPdf(tokenA, v3Bytes, 'policy.pdf', {
      mode: 'replace',
      replaceDocumentId: docAId,
    });
    assert.equal(validReplace.status, 202);
    await queue.onIdle();

    const afterValidReplace = await fetch(`${baseUrl}/api/documents/${docAId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    }).then((r) => r.json());
    assert.equal(afterValidReplace.document.activeVersion.versionNo, 3);
    assert.equal(afterValidReplace.document.status, 'ready');

    // Confirm old v1 storage object and chunks were deleted
    const { error: v1GoneErr } = await clientA.storage
      .from('documents')
      .download(v1StoragePath);
    assert.ok(v1GoneErr, 'Expected superseded v1 storage file to be deleted');

    const { count: v1ChunkCount } = await admin
      .from('chunks')
      .select('id', { count: 'exact', head: true })
      .eq('version_id', aVers![0].id);
    assert.equal(v1ChunkCount, 0);

    // Search/chat finds v3 content and CANNOT surface old v1 content
    const chatNew = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: docAId,
        question: 'What is the retention lock in Clause BETA-V3-TOKEN-774?',
      }),
    }).then((r) => r.json());
    assert.equal(chatNew.meta.abstained, false);
    assert.match(chatNew.assistantMessage.content, /90 days/);

    const chatOld = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId: docAId,
        question: 'What does Clause ALPHA-V1-TOKEN-991 specify?',
      }),
    }).then((r) => r.json());
    assert.equal(chatOld.meta.abstained, true);
    console.log('5. Identical skip, failed-replace preservation, and atomic replace purge passed');

    // 6. HARD DELETE REMOVES FILES, VERSIONS, CHUNKS, AND CITING TURNS (KEEPING UNRELATED TURNS)
    const delRes = await fetch(`${baseUrl}/api/documents/${docAId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.deleted, true);
    assert.ok(delJson.deletedMessagesCount >= 4); // Turn 1 (v1) + chatNew (v3) user+assistant pairs

    const afterDelGet = await fetch(`${baseUrl}/api/documents/${docAId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(afterDelGet.status, 404);

    const { count: remainingChunks } = await admin
      .from('chunks')
      .select('id', { count: 'exact', head: true })
      .eq('document_id', docAId);
    assert.equal(remainingChunks, 0);

    // Turn 2 (citing docKeep) must remain intact in conversation convAId!
    const convAfterDel = await fetch(`${baseUrl}/api/conversations/${convAId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    }).then((r) => r.json());
    assert.equal(convAfterDel.conversation.messages.length, 2);
    assert.match(convAfterDel.conversation.messages[1].content, /HELIOS-DESK-404/);

    // Searching deleted v3 token must abstain
    const chatAfterDelete = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: 'What is the retention lock in Clause BETA-V3-TOKEN-774?',
      }),
    }).then((r) => r.json());
    assert.equal(chatAfterDelete.meta.abstained, true);
    console.log('6. Hard delete purge & selective citing-turn deletion passed');

    console.log('PHASE5_LIVE_VERIFICATION_PASSED');
  } finally {
    for (const uid of [userAId, userBId]) {
      if (!uid) continue;
      const { data: vers } = await admin
        .from('document_versions')
        .select('storage_path')
        .eq('user_id', uid);
      const paths = (vers ?? []).map((v) => v.storage_path as string).filter(Boolean);
      if (paths.length > 0) await admin.storage.from('documents').remove(paths);
      await admin.from('conversations').delete().eq('user_id', uid);
      await admin.from('documents').delete().eq('user_id', uid);
      await admin.auth.admin.deleteUser(uid);
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
