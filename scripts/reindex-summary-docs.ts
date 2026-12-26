#!/usr/bin/env npx tsx
/**
 * 요약으로 색인된 기존 문서를 저장된 본문 전체로 다시 색인 (LAZ-1111)
 *
 * 기본은 예행 실행이다. 대상 수와 예상 청크 수만 출력하고 아무것도 바꾸지 않는다.
 * --apply 를 주면 문서를 하나씩 처리한다. 문서·요약은 그대로 두고 청크와 Qdrant 포인트만 바꾼다.
 * 이미 본문으로 색인된 문서는 건너뛰므로 중간에 멈춰도 다시 실행하면 이어진다. 연속 5건 실패하면 중단한다.
 *
 * 사용:
 *   npx tsx scripts/reindex-summary-docs.ts                              # 예행 실행
 *   npx tsx scripts/reindex-summary-docs.ts --apply --limit 5            # 5건만
 *   npx tsx scripts/reindex-summary-docs.ts --apply --source-type BAALDA # 한 종류만
 * Node 20 으로 실행할 것(배포 이미지와 같은 버전). Node 26 에서는 Qdrant 클라이언트의 undici 가 맞지 않아 실패한다.
 * 환경: DATABASE_URL, QDRANT_URL, QDRANT_COLLECTION, OLLAMA_URL (앱과 같은 값. --apply 는 앞의 셋이 없으면 중단)
 */

import 'dotenv/config';
import type { SourceType } from '@prisma/client';
import { prisma } from '../src/lib/prisma';
import { isIndexedBySummary, reindexSummaryDocument } from '../src/lib/rag/indexer';

const PAGE = 200;
const MAX_CONSECUTIVE_FAILURES = 5;

const argv = process.argv.slice(2);
const value = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const apply = argv.includes('--apply');
const limit = argv.includes('--limit') ? Number(value('--limit')) : Infinity;
const sourceType = value('--source-type') as SourceType | undefined;

async function main(): Promise<number> {
  if (Number.isNaN(limit) || limit <= 0 || (argv.includes('--source-type') && !sourceType)) {
    console.error('--limit 는 1 이상의 숫자, --source-type 은 소스 종류를 줄 것');
    return 64;
  }
  const missing = ['DATABASE_URL', 'QDRANT_URL', 'QDRANT_COLLECTION'].filter((k) => !process.env[k]);
  if (apply && missing.length > 0) {
    console.error(`환경 변수 없음: ${missing.join(', ')}`);
    return 65;
  }

  const targets: { id: string; title: string; sourceType: SourceType; length: number }[] = [];
  let cursor: string | undefined;
  while (targets.length < limit) {
    const page = await prisma.document.findMany({
      where: { summary: { not: null }, ...(sourceType ? { sourceType } : {}) },
      select: { id: true, title: true, sourceType: true, summary: true, content: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    for (const d of page) {
      if (targets.length < limit && await isIndexedBySummary(d, d.sourceType)) {
        targets.push({ id: d.id, title: d.title, sourceType: d.sourceType, length: d.content.length });
      }
    }
    if (page.length < PAGE) break;
    cursor = page[page.length - 1].id;
  }

  const byType: Record<string, number> = {};
  for (const t of targets) byType[t.sourceType] = (byType[t.sourceType] ?? 0) + 1;
  const estimated = targets.reduce((sum, t) => sum + Math.ceil(t.length / 1500), 0);
  console.log(`대상 ${targets.length}건 ${JSON.stringify(byType)}, 예상 청크 약 ${estimated}개`);
  if (!apply) {
    console.log('예행 실행: 바꾼 것 없음. 실제로 실행하려면 --apply');
    return 0;
  }

  let reindexed = 0;
  let skipped = 0;
  let chunks = 0;
  let consecutive = 0;
  const failed: string[] = [];
  for (const [i, t] of targets.entries()) {
    try {
      const result = await reindexSummaryDocument(t.id);
      if (result.status === 'reindexed') reindexed++; else skipped++;
      chunks += result.chunks;
      consecutive = 0;
    } catch (error) {
      failed.push(t.id);
      console.error(`실패 ${t.id} ${t.title}: ${error instanceof Error ? error.message : error}`);
      if (++consecutive >= MAX_CONSECUTIVE_FAILURES) {
        console.error(`연속 ${consecutive}건 실패로 중단 (${i + 1}/${targets.length})`);
        break;
      }
    }
  }
  console.log(`완료: 재색인 ${reindexed}, 건너뜀 ${skipped}, 실패 ${failed.length}, 새 청크 ${chunks}`);
  return failed.length > 0 ? 1 : 0;
}

main()
  .then(async (code) => { await prisma.$disconnect(); process.exit(code); })
  .catch(async (error) => { console.error(error); await prisma.$disconnect(); process.exit(1); });
