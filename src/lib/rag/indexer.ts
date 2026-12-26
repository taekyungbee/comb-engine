import { prisma } from '@/lib/prisma';
import { getEmbeddingProvider } from './embedding';
import { summarizeContent } from '@/lib/llm';
import { createHash, randomUUID } from 'crypto';
import { getQdrantClient, getCollectionName, textToSparse } from '@/lib/qdrant';
import { getAliasEmbeddingText } from './aliases';
import type { Document, SourceType, Prisma } from '@prisma/client';

export interface IndexableItem {
  sourceId: string;
  sourceType: SourceType;
  externalId: string;
  url?: string;
  title: string;
  content: string;
  summary?: string;
  metadata?: Prisma.InputJsonValue;
  tags?: string[];
  publishedAt?: Date;
  collectionId?: string;
  projectId?: string;
  /**
   * (sourceId, externalId) 로 못 찾으면 같은 소스의 같은 title 문서(최신 1건)를 이 externalId 로 넘겨받아 갱신한다.
   * 안정 externalId 를 도입하기 전(매 호출 임의 id)에 쌓인 문서를 중복 없이 흡수하기 위한 1회성 이주 경로.
   */
  adoptByTitle?: boolean;
  /**
   * (sourceId, externalId) 로 못 찾으면 같은 소스·프로젝트의 같은 url 문서(최신 1건)를 이 externalId 로 넘겨받아 갱신한다.
   * 파일마다 url 이 다르므로 제목이 겹치는 문서(README 등)가 많은 경우에도 서로 덮어쓰지 않는다. adoptByTitle 보다 먼저 적용한다.
   */
  adoptByUrl?: boolean;
}

export interface IndexOptions {
  /**
   * true면 LLM 요약을 만들지 않는다(외부 LLM 전송 금지 문서용). 색인은 이 값과 관계없이 항상 본문 전체로 한다.
   * 예전에 요약으로 색인된 문서를 다시 보내면 내용이 같아도 본문으로 다시 색인한다.
   */
  skipSummary?: boolean;
  /** Called before touching an existing document. Title/URL adoption requires this check. */
  authorizeDocument?: (document: { collectionId: string | null; projectId: string | null }) => Promise<void>;
}

function computeHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

const MIN_CONTENT_LENGTH = 10;
export const CHUNK_SIZE = 1500;

/** maxLen 을 넘는 한 줄을 공백 위치에서 나눈다. 알맞은 공백이 없으면 글자 수로 자른다. */
function splitLongLine(line: string, maxLen: number): string[] {
  const parts: string[] = [];
  let rest = line;
  while (rest.length > maxLen) {
    const space = rest.lastIndexOf(' ', maxLen - 1);
    let cut = space >= maxLen / 2 ? space + 1 : maxLen;
    // 이모지 같은 두 칸짜리 문자(서로게이트 쌍)의 가운데를 자르지 않는다
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1]) && /[\uDC00-\uDFFF]/.test(rest[cut])) cut--;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) parts.push(rest);
  return parts;
}

/** 줄 단위 청킹. 임베딩 입력 한도를 넘지 않도록 maxLen 보다 긴 줄도 나눈다 (LAZ-1111) */
function chunkByLines(text: string, maxLen: number): { text: string; index: number }[] {
  const lines = text.split('\n').flatMap((line) => (line.length > maxLen ? splitLongLine(line, maxLen) : [line]));
  const chunks: { text: string; index: number }[] = [];
  let buf = '';
  let idx = 0;

  for (const line of lines) {
    if (buf.length + line.length + 1 > maxLen && buf.length > 0) {
      if (buf.trim()) chunks.push({ text: buf.trim(), index: idx++ });
      buf = '';
    }
    buf += (buf ? '\n' : '') + line;
  }
  if (buf.trim()) chunks.push({ text: buf.trim(), index: idx });
  return chunks;
}

/**
 * Oracle 프로시저/함수를 논리 블록 단위로 분할
 * 분할 기준: PROCEDURE/FUNCTION 헤더, IS/AS 선언부, BEGIN/END, EXCEPTION
 */
function chunkOracleProcedure(content: string): { text: string; index: number }[] {
  // 시그니처 헤더 분리 (CREATE OR REPLACE ... IS/AS 이전)
  const headerMatch = content.match(/^([\s\S]*?(?:PROCEDURE|FUNCTION)\s+\S+[\s\S]*?)(?:\s+(?:IS|AS)\s)/i);
  const chunks: { text: string; index: number }[] = [];
  let idx = 0;

  if (!headerMatch) {
    // 매칭 실패 시 줄 단위 청킹 fallback
    return chunkByLines(content, CHUNK_SIZE);
  }

  const header = headerMatch[1].trim();
  const rest = content.slice(headerMatch[0].length);

  // 헤더 (선언부 포함 시그니처)
  chunks.push(...chunkByLines(header, CHUNK_SIZE).map((c) => ({ ...c, index: idx++ })));

  // EXCEPTION 블록 분리
  const exceptionIdx = rest.search(/\bEXCEPTION\b/i);
  const bodyPart = exceptionIdx >= 0 ? rest.slice(0, exceptionIdx) : rest;
  const exceptionPart = exceptionIdx >= 0 ? rest.slice(exceptionIdx) : '';

  // 본문 — 1500자 초과 시 줄 단위 청킹
  if (bodyPart.trim()) {
    const bodyChunks = bodyPart.trim().length <= CHUNK_SIZE
      ? [{ text: bodyPart.trim(), index: idx++ }]
      : chunkByLines(bodyPart.trim(), CHUNK_SIZE).map((c) => ({ ...c, index: idx++ }));
    chunks.push(...bodyChunks);
  }

  // EXCEPTION 블록
  if (exceptionPart.trim()) {
    chunks.push(...chunkByLines(exceptionPart.trim(), CHUNK_SIZE).map((c) => ({ ...c, index: idx++ })));
  }

  return chunks.filter((c) => c.text.length >= 20);
}

/**
 * YouTube 타임스탬프 마커([MM:SS])로 분할 후 CHUNK_SIZE 초과 시 재분할
 * 수집기에서 [MM:SS]\n{text} 형식으로 저장한 자막에 적용
 */
function chunkYouTubeByTimestamp(content: string): { text: string; index: number }[] {
  // [MM:SS] 마커로 구간 분리
  const sections = content.split(/\n(?=\[\d{2}:\d{2}\]\n)/);
  const chunks: { text: string; index: number }[] = [];
  let idx = 0;

  for (const section of sections) {
    const trimmed = section.trim();
    if (!trimmed) continue;

    if (trimmed.length <= CHUNK_SIZE) {
      chunks.push({ text: trimmed, index: idx++ });
    } else {
      // 5분 구간이 너무 긴 경우 줄 단위 재분할 (헤더 보존)
      const headerMatch = trimmed.match(/^(\[\d{2}:\d{2}\]\n)/);
      const header = headerMatch ? headerMatch[1] : '';
      const body = header ? trimmed.slice(header.length) : trimmed;
      const subChunks = chunkByLines(body, CHUNK_SIZE - header.length);
      for (const sub of subChunks) {
        chunks.push({ text: `${header}${sub.text}`, index: idx++ });
      }
    }
  }

  return chunks.length > 0 ? chunks : chunkByLines(content, CHUNK_SIZE);
}

/** 소스 타입별 스마트 청킹 */
function smartChunk(content: string, opts: { sourceType: string }): { text: string; index: number }[] {
  if (content.length <= CHUNK_SIZE) return [{ text: content, index: 0 }];

  // YouTube: [MM:SS] 타임스탬프 마커 기반 분할 (5분 단위 구간)
  if (opts.sourceType === 'YOUTUBE_CHANNEL' && /\[\d{2}:\d{2}\]\n/.test(content)) {
    const ytChunks = chunkYouTubeByTimestamp(content);
    if (ytChunks.length > 1) return ytChunks;
  }

  // Oracle 프로시저/함수: 논리 블록 단위 분할 (DATABASE + ORACLE_SCHEMA 모두 적용)
  if (['DATABASE', 'ORACLE_SCHEMA'].includes(opts.sourceType) && /(?:PROCEDURE|FUNCTION)/i.test(content)) {
    const oracleChunks = chunkOracleProcedure(content);
    if (oracleChunks.length > 1) return oracleChunks;
  }

  return chunkByLines(content, CHUNK_SIZE);
}

/** 현재 청크가 본문이 아니라 저장된 요약으로 만들어졌는지 확인. 요약이 있어도 본문으로 색인된 문서는 false. */
export async function isIndexedBySummary(document: { id: string; summary: string | null }, sourceType: string): Promise<boolean> {
  if (!document.summary) return false;
  const chunks = await prisma.documentChunk.findMany({
    where: { documentId: document.id },
    select: { content: true },
    orderBy: { chunkIndex: 'asc' },
  });
  const summaryChunks = smartChunk(document.summary, { sourceType });
  return chunks.length === summaryChunks.length && chunks.every((c, i) => c.content === summaryChunks[i].text);
}

export async function indexItem(item: IndexableItem, options: IndexOptions = {}): Promise<'new' | 'updated' | 'skipped'> {
  const { skipSummary = false } = options;

  // 쓰레기 데이터 필터링: 10자 미만 콘텐츠 제외
  if (item.content.trim().length < MIN_CONTENT_LENGTH) {
    console.warn(`[Indexer] 콘텐츠 너무 짧아 스킵 (${item.content.trim().length}자): ${item.title}`);
    return 'skipped';
  }

  const contentHash = computeHash(item.content);

  // 중복 체크
  let adopted = false;
  let existing = await prisma.document.findUnique({
    where: {
      sourceId_externalId: {
        sourceId: item.sourceId,
        externalId: item.externalId,
      },
    },
  });

  if (existing) {
    await options.authorizeDocument?.(existing);
  } else if (item.adoptByTitle || (item.adoptByUrl && item.url)) {
    // 안정 externalId 이주: 같은 소스의 같은 url(우선) 또는 같은 title 의 최신 문서를 이 externalId 로 넘겨받는다
    if (!options.authorizeDocument) throw new Error('Title/URL adoption requires document authorization');
    let candidate = item.adoptByUrl && item.url
      ? await prisma.document.findFirst({
          where: { sourceId: item.sourceId, projectId: item.projectId ?? null, url: item.url },
          orderBy: { collectedAt: 'desc' },
        })
      : null;
    if (!candidate && item.adoptByTitle) {
      candidate = await prisma.document.findFirst({
        where: { sourceId: item.sourceId, title: item.title },
        orderBy: { collectedAt: 'desc' },
      });
    }
    if (candidate) {
      await options.authorizeDocument(candidate);
      existing = candidate;
      adopted = true;
      console.log(`[Indexer] externalId 이주: "${item.title}" ${candidate.externalId ?? '(none)'} → ${item.externalId}`);
    }
  }

  if (existing) {
    if (existing.contentHash === contentHash) {
      // 요약만 색인된 문서를 본문 색인으로 바꿀 때는 내용이 같아도 다시 색인한다 (LAZ-1111)
      const switchToFullText = skipSummary && !item.summary && await isIndexedBySummary(existing, item.sourceType);
      if (!switchToFullText) {
        if (adopted) await prisma.document.update({ where: { id: existing.id }, data: { externalId: item.externalId } });
        return 'skipped';
      }
    }
    const summary = skipSummary
      ? (item.summary || null)
      : (item.summary || await generateSummary(item.title, item.content, item.sourceType));

    // 요약은 표시용으로만 저장하고 색인은 본문 전체로 한다 (LAZ-1111)
    // 임베딩을 먼저 끝낸다. 실패하면 문서·청크·포인트를 바꾸지 않았으므로 이전 상태 그대로 다시 시도할 수 있다
    const embedded = await embedChunks(item.content, item.sourceType, item.title);

    const documentId = existing.id;
    await saveChunks(documentId, embedded, item.sourceType, {
      title: item.title,
      projectId: item.projectId ?? existing.projectId ?? undefined,
      collectionId: item.collectionId ?? existing.collectionId ?? undefined,
      url: item.url ?? existing.url ?? undefined,
    }, (tx) => tx.document.update({
      where: { id: documentId },
      data: {
        title: item.title,
        content: item.content,
        contentHash,
        summary,
        metadata: item.metadata ?? {},
        tags: item.tags ?? [],
        publishedAt: item.publishedAt,
        url: item.url,
        projectId: item.projectId,
        ...(adopted ? { externalId: item.externalId } : {}),
      },
    }));
    return 'updated';
  }

  const summary = skipSummary
    ? (item.summary || null)
    : (item.summary || await generateSummary(item.title, item.content, item.sourceType));

  // 신규 문서 (임베딩에 실패하면 문서를 만들지 않는다)
  const embedded = await embedChunks(item.content, item.sourceType, item.title);
  const documentId = randomUUID();
  await saveChunks(documentId, embedded, item.sourceType, {
    title: item.title,
    projectId: item.projectId,
    collectionId: item.collectionId,
    url: item.url,
  }, (tx) => tx.document.create({
    data: {
      id: documentId,
      sourceId: item.sourceId,
      sourceType: item.sourceType,
      externalId: item.externalId,
      url: item.url,
      title: item.title,
      content: item.content,
      contentHash,
      summary,
      metadata: item.metadata ?? {},
      tags: item.tags ?? [],
      publishedAt: item.publishedAt,
      collectionId: item.collectionId,
      projectId: item.projectId,
    },
  }));
  return 'new';
}

/** 요약으로 색인된 기존 문서를 저장된 본문 전체로 다시 색인한다 (scripts/reindex-summary-docs.ts) */
export function reindexSummaryDocument(documentId: string): Promise<ReindexResult> {
  return reindexStoredDocument(documentId, (document) => isIndexedBySummary(document, document.sourceType));
}

/** maxLength 글자를 넘는 청크가 있는 기존 문서를 지금 기준으로 다시 나눠 색인한다 (LAZ-1117) */
export async function reindexLongChunkDocument(documentId: string, maxLength: number): Promise<ReindexResult> {
  if (maxLength < CHUNK_SIZE) throw new Error(`글자 수는 ${CHUNK_SIZE} 이상이어야 함`);
  return reindexStoredDocument(documentId, async (document) => {
    const chunks = await prisma.documentChunk.findMany({ where: { documentId: document.id }, select: { content: true } });
    // 대상을 고르는 SQL 의 char_length 와 같은 단위(코드 포인트)로 센다
    return chunks.some((c) => [...c.content].length > maxLength);
  });
}

export interface ReindexResult {
  status: 'reindexed' | 'skipped';
  chunks: number;
}

/**
 * needsReindex 가 true 인 기존 문서를 저장된 본문으로 다시 색인한다.
 * 문서와 요약은 그대로 두고 청크만 바꾼다. 실패하면 이전 청크가 그대로 남아 다시 실행할 수 있다.
 */
async function reindexStoredDocument(documentId: string, needsReindex: (document: Document) => Promise<boolean>): Promise<ReindexResult> {
  const document = await prisma.document.findUnique({ where: { id: documentId } });
  if (!document || !(await needsReindex(document))) return { status: 'skipped', chunks: 0 };

  const embedded = await embedChunks(document.content, document.sourceType, document.title);
  await saveChunks(documentId, embedded, document.sourceType, {
    title: document.title,
    projectId: document.projectId,
    collectionId: document.collectionId,
    url: document.url,
  }, async (tx) => {
    // 값은 그대로 두고 문서를 잠근다. 임베딩하는 동안 내용이 바뀌었으면 옛 본문으로 덮어쓰지 않도록 중단한다
    const { count } = await tx.document.updateMany({
      where: { id: documentId, contentHash: document.contentHash },
      data: { contentHash: document.contentHash, updatedAt: document.updatedAt },
    });
    if (count === 0) throw new Error('색인하는 동안 문서가 바뀌거나 삭제됨');
  });
  return { status: 'reindexed', chunks: embedded.length };
}

async function generateSummary(title: string, content: string, sourceType: string): Promise<string | null> {
  if (content.length < 200) return null;

  try {
    return await summarizeContent(title, content, sourceType);
  } catch (error) {
    console.warn(`[Indexer] 요약 생성 실패: ${title}`, error);
    return null;
  }
}

export interface ChunkPayloadContext {
  title?: string;
  projectId?: string | null;
  collectionId?: string | null;
  url?: string | null;
}

/**
 * Qdrant 포인트 payload — 검색(search.ts)이 읽는 키와 재색인 스크립트(scripts/reindex-full.ts)가 같은 형식을 쓴다.
 * project_id 는 검색의 프로젝트 필터 키이므로 반드시 넣는다(없으면 생략).
 */
export function buildChunkPayload(
  chunk: { id: string; content: string },
  documentId: string,
  sourceType: SourceType,
  ctx: ChunkPayloadContext,
): Record<string, unknown> {
  return {
    chunk_id: chunk.id,
    content: chunk.content,
    title: ctx.title || '',
    source_type: sourceType,
    document_id: documentId,
    ...(ctx.projectId ? { project_id: ctx.projectId } : {}),
    ...(ctx.collectionId ? { collection_id: ctx.collectionId } : {}),
    ...(ctx.url ? { url: ctx.url } : {}),
  };
}

interface EmbeddedChunk {
  text: string;
  index: number;
  dense: number[];
  /** 코드명↔한국어 별칭 브릿지용 벡터 */
  alias: number[];
}

/** 본문을 청크로 나누고 bge-m3 임베딩을 만든다. DB·Qdrant 는 바꾸지 않는다. */
async function embedChunks(content: string, sourceType: SourceType, title: string): Promise<EmbeddedChunk[]> {
  const chunks = smartChunk(content, { sourceType });
  console.log(`[Indexer] smartChunk(${sourceType}): ${content.length}자 → ${chunks.length}개 청크`);

  const provider = getEmbeddingProvider();
  const dense = await provider.embedBatch(chunks.map((c) => c.text));
  const alias = await provider.embedBatch(chunks.map((c) => getAliasEmbeddingText(title, c.text)));
  if (dense.length !== chunks.length || alias.length !== chunks.length) {
    throw new Error(`임베딩 수가 청크 수와 다름 (청크 ${chunks.length}, 본문 ${dense.length}, 별칭 ${alias.length})`);
  }
  return chunks.map((c, i) => ({ ...c, dense: dense[i], alias: alias[i] }));
}

/**
 * 문서와 청크를 DB 에, 포인트를 Qdrant 에 함께 저장한다. 기존 문서면 청크와 포인트를 새것으로 바꾼다.
 * Qdrant 작업을 DB 트랜잭션 안에서 하므로 실패하면 DB 가 되돌아가고, 같은 내용을 다시 등록할 수 있다.
 * writeDocument 는 트랜잭션의 첫 작업이다. 문서 행을 잠가 같은 문서의 동시 갱신이 서로의 포인트를 지우지 않게 한다.
 */
async function saveChunks(
  documentId: string,
  chunks: EmbeddedChunk[],
  sourceType: SourceType,
  ctx: ChunkPayloadContext,
  writeDocument: (tx: Prisma.TransactionClient) => Promise<unknown>,
): Promise<void> {
  const qdrant = getQdrantClient();
  const collection = getCollectionName();
  // 청크 ID(UUID)를 Qdrant 포인트 ID 로도 쓴다
  const rows = chunks.map((chunk) => ({
    id: randomUUID(),
    documentId,
    content: chunk.text,
    chunkIndex: chunk.index,
    tokenCount: Math.ceil(chunk.text.length / 4),
  }));
  const points = rows.map((row, i) => ({
    id: row.id,
    vector: { dense: chunks[i].dense, text: textToSparse(row.content), alias: chunks[i].alias },
    payload: buildChunkPayload(row, documentId, sourceType, ctx),
  }));
  const ids = rows.map((row) => row.id);

  let previousIds: string[] = [];
  let upsertStarted = false;
  let cleanupStarted = false;
  try {
    await prisma.$transaction(async (tx) => {
      await writeDocument(tx);
      previousIds = (await tx.documentChunk.findMany({ where: { documentId }, select: { id: true } })).map((c) => c.id);
      await tx.documentChunk.deleteMany({ where: { documentId } });
      await tx.documentChunk.createMany({ data: rows });

      upsertStarted = true;
      await qdrant.upsert(collection, { wait: true, points });
      cleanupStarted = true;
      await deleteStalePoints(documentId, ids, previousIds);
    }, { maxWait: 10_000, timeout: 60_000 });
    console.log(`[Indexer] Qdrant 적재: ${points.length}개`);
  } catch (error) {
    if (upsertStarted) await rollbackPoints(documentId, ids, cleanupStarted ? previousIds : null);
    throw error;
  }
}

/**
 * 저장에 실패했을 때 새 포인트를 지운다.
 * previousIds 를 주면(옛 포인트 삭제를 시작한 뒤의 실패) 옛 포인트가 모두 남아 있을 때만 지운다 — 문서가 검색에서 사라지는 것을 막는다.
 * 여기서 지우지 못한 포인트는 같은 문서를 다시 등록할 때 document_id 로 정리된다.
 */
async function rollbackPoints(documentId: string, ids: string[], previousIds: string[] | null): Promise<void> {
  const qdrant = getQdrantClient();
  const collection = getCollectionName();
  try {
    if (previousIds) {
      const remaining = previousIds.length > 0
        ? await qdrant.retrieve(collection, { ids: previousIds, with_payload: false, with_vector: false })
        : [];
      if (remaining.length !== previousIds.length) {
        console.warn(`[Indexer] 옛 포인트가 이미 지워져 새 포인트를 남김: ${documentId}`);
        return;
      }
    }
    await qdrant.delete(collection, { wait: true, points: ids });
  } catch (error) {
    console.error(`[Indexer] 새 포인트 정리 실패: ${documentId}`, error);
  }
}

/**
 * 문서의 현재 청크가 아닌 Qdrant 포인트 삭제.
 * document_id 필터로 지우므로 이전 갱신에서 남은 포인트도 함께 정리된다.
 * document_id 가 없는 레거시 포인트는 옛 청크 ID 로 지운다. 일부만 지워지지 않도록 한 요청으로 보낸다.
 */
async function deleteStalePoints(documentId: string, currentIds: string[], previousIds: string[]): Promise<void> {
  await getQdrantClient().delete(getCollectionName(), {
    wait: true,
    filter: {
      should: [
        { must: [{ key: 'document_id', match: { value: documentId } }], must_not: [{ has_id: currentIds }] },
        ...(previousIds.length > 0 ? [{ has_id: previousIds }] : []),
      ],
    },
  });
}

/**
 * 문서 삭제 — Qdrant 포인트(document_id 필터 + 기존 청크 ID) 먼저, 그 다음 Postgres(청크는 cascade).
 * 수집기 전체 동기화에서 사라진 항목 정리용. Qdrant 삭제 실패는 던진다(Postgres 만 지워 고아를 만들지 않기 위해).
 */
export async function deleteDocuments(documentIds: string[]): Promise<{ documents: number; qdrantFiltered: number }> {
  if (documentIds.length === 0) return { documents: 0, qdrantFiltered: 0 };
  const qdrant = getQdrantClient();
  const collection = getCollectionName();
  const BATCH = 200;
  for (let i = 0; i < documentIds.length; i += BATCH) {
    const ids = documentIds.slice(i, i + BATCH);
    // Legacy /api/embed points may have only chunk_id (their point ID), with no document_id.
    const chunks = await prisma.documentChunk.findMany({
      where: { documentId: { in: ids } },
      select: { id: true },
    });
    await qdrant.delete(collection, {
      wait: true,
      filter: { must: [{ key: 'document_id', match: { any: ids } }] },
    });
    for (let j = 0; j < chunks.length; j += BATCH) {
      await qdrant.delete(collection, { wait: true, points: chunks.slice(j, j + BATCH).map((c) => c.id) });
    }
  }
  const res = await prisma.document.deleteMany({ where: { id: { in: documentIds } } });
  console.log(`[Indexer] 문서 삭제: ${res.count}개 (Qdrant document_id 필터 ${documentIds.length}건)`);
  return { documents: res.count, qdrantFiltered: documentIds.length };
}

export async function getIndexStats(projectId?: string) {
  const docFilter = projectId ? { projectId } : {};

  const [documentCount, chunkCount, sourceBreakdown] = await Promise.all([
    prisma.document.count({ where: docFilter }),
    prisma.documentChunk.count({
      where: projectId ? { document: { projectId } } : undefined,
    }),
    prisma.document.groupBy({
      by: ['sourceType'],
      where: docFilter,
      _count: { id: true },
    }),
  ]);

  return {
    documentCount,
    chunkCount,
    sourceBreakdown: sourceBreakdown.map((s) => ({
      sourceType: s.sourceType,
      count: s._count.id,
    })),
  };
}
