import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const mocks = vi.hoisted(() => ({
  document: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
  documentChunk: { findMany: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn() },
  transaction: vi.fn(),
  retrieve: vi.fn(),
  deletePoints: vi.fn(),
  upsert: vi.fn(),
  embedBatch: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({ prisma: { document: mocks.document, documentChunk: mocks.documentChunk, $transaction: mocks.transaction } }));
vi.mock('@/lib/qdrant', () => ({
  getQdrantClient: () => ({ delete: mocks.deletePoints, upsert: mocks.upsert, retrieve: mocks.retrieve }), getCollectionName: () => 'test', textToSparse: vi.fn(),
}));
vi.mock('@/lib/llm', () => ({ summarizeContent: vi.fn() }));
vi.mock('./embedding', () => ({ getEmbeddingProvider: () => ({ embedBatch: mocks.embedBatch }) }));
import { summarizeContent } from '@/lib/llm';
import { deleteDocuments, indexItem, reindexLongChunkDocument, reindexSummaryDocument } from './indexer';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.transaction.mockImplementation(async (run: (tx: object) => Promise<unknown>) => run({ document: mocks.document, documentChunk: mocks.documentChunk }));
  mocks.document.updateMany.mockResolvedValue({ count: 1 });
  mocks.documentChunk.findMany.mockResolvedValue([]);
});

type ChunkRow = { id: string; content: string };
const createdRows = (): ChunkRow[] => mocks.documentChunk.createMany.mock.calls.flatMap(([{ data }]) => data);
const createdText = () => createdRows().map((c) => c.content);
const staleFilter = (documentId: string, previousIds: string[]) => ({
  wait: true,
  filter: {
    should: [
      { must: [{ key: 'document_id', match: { value: documentId } }], must_not: [{ has_id: createdRows().map((c) => c.id) }] },
      { has_id: previousIds },
    ],
  },
});

function expectNoWrites() {
  for (const write of [mocks.document.create, mocks.document.update, mocks.document.updateMany, mocks.documentChunk.createMany, mocks.documentChunk.deleteMany, mocks.upsert, mocks.deletePoints]) {
    expect(write).not.toHaveBeenCalled();
  }
}

describe('indexItem title adoption authorization', () => {
  const item = { sourceId: 's1', sourceType: 'API_INGEST' as const, externalId: 'new-id', title: 'same title', content: 'updated document body', adoptByTitle: true };

  it('requires caller authorization for title adoption', async () => {
    mocks.document.findUnique.mockResolvedValue(null);
    await expect(indexItem(item)).rejects.toThrow('requires document authorization');
    expect(mocks.document.findFirst).not.toHaveBeenCalled();
    expect(mocks.document.update).not.toHaveBeenCalled();
  });

  it('authorizes the selected document before any identity/content/chunk mutation', async () => {
    const candidate = { id: 'private-doc', collectionId: 'other-private', projectId: 'p1' };
    mocks.document.findUnique.mockResolvedValue(null);
    mocks.document.findFirst.mockResolvedValue(candidate);
    const authorizeDocument = vi.fn().mockRejectedValue(new Error('Forbidden'));
    await expect(indexItem(item, { authorizeDocument })).rejects.toThrow('Forbidden');
    expect(authorizeDocument).toHaveBeenCalledWith(candidate);
    expect(mocks.document.update).not.toHaveBeenCalled();
    expect(mocks.documentChunk.deleteMany).not.toHaveBeenCalled();
  });

  it('also checks an externalId match so adoption cannot bypass access via a known ID', async () => {
    mocks.document.findUnique.mockResolvedValue({ id: 'private-doc', collectionId: 'other-private' });
    await expect(indexItem(item, { authorizeDocument: vi.fn().mockRejectedValue(new Error('Forbidden')) })).rejects.toThrow('Forbidden');
    expect(mocks.document.update).not.toHaveBeenCalled();
    expect(mocks.documentChunk.deleteMany).not.toHaveBeenCalled();
  });
});

describe('deleteDocuments legacy points', () => {
  it('deletes points by chunk ID before removing the PostgreSQL mapping', async () => {
    mocks.documentChunk.findMany.mockResolvedValue([{ id: 'legacy-chunk' }]);
    mocks.deletePoints.mockResolvedValue({});
    mocks.document.deleteMany.mockResolvedValue({ count: 1 });
    await expect(deleteDocuments(['d1'])).resolves.toEqual({ documents: 1, qdrantFiltered: 1 });
    expect(mocks.deletePoints).toHaveBeenCalledWith('test', { wait: true, points: ['legacy-chunk'] });
    expect(mocks.deletePoints.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.document.deleteMany.mock.invocationCallOrder[0]);
  });

  it('retains PostgreSQL documents/chunks if legacy point deletion fails', async () => {
    mocks.documentChunk.findMany.mockResolvedValue([{ id: 'legacy-chunk' }]);
    mocks.deletePoints.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Qdrant unavailable'));
    await expect(deleteDocuments(['d1'])).rejects.toThrow('Qdrant unavailable');
    expect(mocks.document.deleteMany).not.toHaveBeenCalled();
  });
});

describe('indexItem 갱신 시 옛 Qdrant 포인트 정리', () => {
  const item = { sourceId: 's1', sourceType: 'API_INGEST' as const, externalId: 'e1', title: '제목', content: '바뀐 본문입니다. 충분히 긴 내용.' };

  beforeEach(() => {
    mocks.document.findUnique.mockResolvedValue({ id: 'd1', contentHash: 'old-hash' });
    mocks.documentChunk.findMany.mockResolvedValue([{ id: 'old-chunk' }]);
    mocks.embedBatch.mockImplementation(async (texts: string[]) => texts.map(() => [0.1]));
    mocks.upsert.mockResolvedValue({});
    mocks.deletePoints.mockResolvedValue({});
  });

  it('새 포인트를 적재한 뒤 이 문서의 옛 포인트만 지운다', async () => {
    await expect(indexItem(item, { skipSummary: true })).resolves.toBe('updated');
    expect(mocks.deletePoints).toHaveBeenCalledExactlyOnceWith('test', staleFilter('d1', ['old-chunk']));
    expect(mocks.upsert.mock.invocationCallOrder[0]).toBeLessThan(mocks.deletePoints.mock.invocationCallOrder[0]);
  });

  it('적재에 실패하면 오류를 던지고 새 포인트만 지운다', async () => {
    mocks.upsert.mockRejectedValue(new Error('Qdrant unavailable'));
    await expect(indexItem(item, { skipSummary: true })).rejects.toThrow('Qdrant unavailable');
    expect(mocks.deletePoints).toHaveBeenCalledExactlyOnceWith('test', { wait: true, points: createdRows().map((c) => c.id) });
  });

  it.each([
    ['남아 있으면 새 포인트를 지운다', [{ id: 'old-chunk' }], 2],
    ['이미 지워졌으면 새 포인트를 남긴다', [], 1],
  ])('옛 포인트 삭제 요청이 실패했을 때 옛 포인트가 %s', async (_name, remaining, deleteCalls) => {
    mocks.deletePoints.mockRejectedValueOnce(new Error('timeout'));
    mocks.retrieve.mockResolvedValue(remaining);
    await expect(indexItem(item, { skipSummary: true })).rejects.toThrow('timeout');
    expect(mocks.deletePoints).toHaveBeenCalledTimes(deleteCalls);
  });

  it('새 포인트를 정리하지 못해도 처음 오류를 그대로 던진다', async () => {
    mocks.upsert.mockRejectedValue(new Error('Qdrant unavailable'));
    mocks.deletePoints.mockRejectedValue(new Error('cleanup failed'));
    await expect(indexItem(item, { skipSummary: true })).rejects.toThrow('Qdrant unavailable');
  });

  it('DB 작업이 실패하면 Qdrant 를 건드리지 않는다', async () => {
    mocks.documentChunk.createMany.mockRejectedValue(new Error('DB unavailable'));
    await expect(indexItem(item, { skipSummary: true })).rejects.toThrow('DB unavailable');
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.deletePoints).not.toHaveBeenCalled();
  });

  it('새 문서는 문서와 포인트에 같은 ID 를 쓴다', async () => {
    mocks.document.findUnique.mockResolvedValue(null);
    mocks.documentChunk.findMany.mockResolvedValue([]);
    await expect(indexItem(item, { skipSummary: true })).resolves.toBe('new');
    const { id } = mocks.document.create.mock.calls[0][0].data;
    expect(mocks.upsert.mock.calls[0][1].points[0]).toMatchObject({ id: createdRows()[0].id, payload: { document_id: id, chunk_id: createdRows()[0].id } });
  });
});

describe('indexItem url 이주', () => {
  const url = 'file:///wiki/pages/a.md';
  const item = { sourceId: 's1', sourceType: 'API_INGEST' as const, externalId: 'url-id', url, title: '바뀐 제목', content: '본문은 그대로인 문서입니다.', adoptByUrl: true };
  const contentHash = createHash('sha256').update(item.content).digest('hex');

  beforeEach(() => { mocks.document.findUnique.mockResolvedValue(null); });

  it('제목이 바뀌어도 같은 소스·프로젝트·url 의 최신 문서를 이어받는다', async () => {
    const legacy = { id: 'legacy', externalId: 'old-id', contentHash };
    mocks.document.findFirst.mockResolvedValue(legacy);
    mocks.document.update.mockResolvedValue(legacy);
    await expect(indexItem(item, { authorizeDocument: vi.fn() })).resolves.toBe('skipped');
    expect(mocks.document.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { sourceId: 's1', projectId: null, url }, orderBy: { collectedAt: 'desc' },
    });
    expect(mocks.document.update).toHaveBeenCalledWith({ where: { id: 'legacy' }, data: { externalId: 'url-id' } });
    expect(mocks.document.create).not.toHaveBeenCalled();
  });

  it('url 로 못 찾으면 adoptByTitle 이 켜진 경우에만 제목으로 찾는다', async () => {
    const moved = { id: 'moved', externalId: 'old-id', contentHash };
    mocks.document.findFirst.mockImplementation(async ({ where }: { where: { title?: string } }) => (where.title ? moved : null));
    mocks.document.update.mockResolvedValue(moved);
    await expect(indexItem({ ...item, adoptByTitle: true }, { authorizeDocument: vi.fn() })).resolves.toBe('skipped');
    expect(mocks.document.findFirst).toHaveBeenCalledTimes(2);
    expect(mocks.document.update).toHaveBeenCalledWith({ where: { id: 'moved' }, data: { externalId: 'url-id' } });
  });

  it('권한 검사 없이는 이어받지 않는다', async () => {
    await expect(indexItem(item)).rejects.toThrow('requires document authorization');
    expect(mocks.document.findFirst).not.toHaveBeenCalled();
  });

  it('권한이 없는 문서는 바꾸지 않는다', async () => {
    mocks.document.findFirst.mockResolvedValue({ id: 'private-doc' });
    await expect(indexItem(item, { authorizeDocument: vi.fn().mockRejectedValue(new Error('Forbidden')) })).rejects.toThrow('Forbidden');
    expect(mocks.document.update).not.toHaveBeenCalled();
  });

  it('url 이 다르면 제목이 같아도 이어받지 않는다', async () => {
    mocks.document.findFirst.mockImplementation(async ({ where }: { where: { title?: string } }) => (where.title ? { id: 'same-title' } : null));
    mocks.document.create.mockResolvedValue({ id: 'd3' });
    mocks.embedBatch.mockResolvedValue([[0.1]]);
    await expect(indexItem(item, { authorizeDocument: vi.fn(), skipSummary: true })).resolves.toBe('new');
    expect(mocks.document.update).not.toHaveBeenCalled();
  });
});

describe('indexItem 요약 색인을 본문 색인으로 교체', () => {
  const lines = Array.from({ length: 60 }, (_, i) => `${i}번째 줄: 본문 뒤쪽까지 검색되어야 하는 내용입니다.`);
  const content = lines.join('\n');
  const summary = '- 요약 한 줄';
  const item = { sourceId: 's1', sourceType: 'API_INGEST' as const, externalId: 'e1', title: '제목', content };
  const contentHash = createHash('sha256').update(content).digest('hex');
  const stored = (chunks: string[], docSummary: string | null = summary) => {
    mocks.document.findUnique.mockResolvedValue({ id: 'd1', contentHash, summary: docSummary });
    mocks.documentChunk.findMany.mockResolvedValue(chunks.map((text, i) => ({ id: `old-${i}`, content: text })));
  };

  beforeEach(() => {
    mocks.embedBatch.mockImplementation(async (texts: string[]) => texts.map(() => [0.1]));
    mocks.upsert.mockResolvedValue({});
    mocks.deletePoints.mockResolvedValue({});
  });

  it('내용이 같아도 요약으로 색인된 문서는 본문 전체로 다시 색인한다', async () => {
    stored([summary]);
    await expect(indexItem(item, { skipSummary: true })).resolves.toBe('updated');
    const chunks = createdText();
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('\n')).toBe(content);
    expect(mocks.document.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ summary: null }) }));
    expect(mocks.deletePoints).toHaveBeenCalledExactlyOnceWith('test', staleFilter('d1', ['old-0']));
  });

  it('본문으로 색인된 문서는 요약이 따로 저장돼 있어도 건너뛴다', async () => {
    stored([lines.slice(0, 30).join('\n'), lines.slice(30).join('\n')]);
    await expect(indexItem(item, { skipSummary: true })).resolves.toBe('skipped');
    expect(mocks.documentChunk.deleteMany).not.toHaveBeenCalled();
  });

  it('skipSummary 가 없거나 저장된 요약이 없으면 그대로 건너뛴다', async () => {
    stored([summary]);
    await expect(indexItem(item)).resolves.toBe('skipped');
    stored([summary], null);
    await expect(indexItem(item, { skipSummary: true })).resolves.toBe('skipped');
    expect(mocks.documentChunk.deleteMany).not.toHaveBeenCalled();
  });
});

describe('본문 전체 색인', () => {
  const lines = Array.from({ length: 200 }, (_, i) => `${i}번째 줄: 본문 뒤쪽까지 검색되어야 하는 내용입니다.`);
  const content = lines.join('\n');
  const item = { sourceId: 's1', sourceType: 'BAALDA' as const, externalId: 'e1', title: '제목', content };

  beforeEach(() => {
    mocks.documentChunk.findMany.mockResolvedValue([{ id: 'old-0', content: '- 요약 한 줄' }]);
    mocks.embedBatch.mockImplementation(async (texts: string[]) => texts.map(() => [0.1]));
    mocks.upsert.mockResolvedValue({});
    mocks.deletePoints.mockResolvedValue({});
    vi.mocked(summarizeContent).mockResolvedValue('- 요약 한 줄');
  });

  it('새 문서는 요약이 있어도 본문 전체를 색인하고 요약은 저장만 한다', async () => {
    mocks.document.findUnique.mockResolvedValue(null);
    mocks.document.create.mockResolvedValue({ id: 'd1' });
    await expect(indexItem(item)).resolves.toBe('new');
    expect(createdText().join('\n')).toBe(content);
    expect(mocks.document.create).toHaveBeenCalledWith({ data: expect.objectContaining({ summary: '- 요약 한 줄' }) });
  });

  it('수집기가 요약을 넘겨도 본문 전체를 색인한다', async () => {
    mocks.document.findUnique.mockResolvedValue(null);
    mocks.document.create.mockResolvedValue({ id: 'd1' });
    await indexItem({ ...item, summary: '수집기 요약' });
    expect(createdText().join('\n')).toBe(content);
    expect(summarizeContent).not.toHaveBeenCalled();
  });

  it('내용이 바뀐 문서도 요약이 있어도 본문 전체로 갱신한다', async () => {
    mocks.document.findUnique.mockResolvedValue({ id: 'd1', contentHash: 'old-hash' });
    await expect(indexItem(item)).resolves.toBe('updated');
    expect(createdText().join('\n')).toBe(content);
  });

  describe('reindexSummaryDocument', () => {
    const updatedAt = new Date('2026-01-01');
    const document = { id: 'd1', contentHash: 'h1', updatedAt, title: '제목', content, summary: '- 요약 한 줄', sourceType: 'BAALDA', projectId: 'p1', collectionId: null, url: null };

    it('저장된 본문으로 다시 색인하고 새 포인트를 적재한 뒤 이전 포인트를 지운다', async () => {
      mocks.document.findUnique.mockResolvedValue(document);
      const result = await reindexSummaryDocument('d1');
      expect(createdText().length).toBeGreaterThan(1);
      expect(result).toEqual({ status: 'reindexed', chunks: createdText().length });
      expect(createdText().join('\n')).toBe(content);
      expect(mocks.document.update).not.toHaveBeenCalled();
      expect(mocks.document.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: 'd1', contentHash: 'h1' }, data: { contentHash: 'h1', updatedAt } });
      expect(mocks.deletePoints).toHaveBeenCalledExactlyOnceWith('test', staleFilter('d1', ['old-0']));
      expect(mocks.upsert.mock.calls[0][1].points[0].payload).toMatchObject({ project_id: 'p1', document_id: 'd1' });
    });

    it('이미 본문으로 색인된 문서는 건너뛴다', async () => {
      mocks.document.findUnique.mockResolvedValue(document);
      mocks.documentChunk.findMany.mockResolvedValue([{ id: 'c1', content: lines[0] }]);
      await expect(reindexSummaryDocument('d1')).resolves.toEqual({ status: 'skipped', chunks: 0 });
      expect(mocks.documentChunk.createMany).not.toHaveBeenCalled();
    });

    it('임베딩에 실패하면 아무것도 바꾸지 않는다', async () => {
      mocks.document.findUnique.mockResolvedValue(document);
      mocks.embedBatch.mockRejectedValue(new Error('Ollama unavailable'));
      await expect(reindexSummaryDocument('d1')).rejects.toThrow('Ollama unavailable');
      expectNoWrites();
    });

    it('Qdrant 적재에 실패하면 새 포인트만 지운다', async () => {
      mocks.document.findUnique.mockResolvedValue(document);
      mocks.upsert.mockRejectedValue(new Error('Qdrant unavailable'));
      await expect(reindexSummaryDocument('d1')).rejects.toThrow('Qdrant unavailable');
      expect(mocks.deletePoints).toHaveBeenCalledExactlyOnceWith('test', { wait: true, points: createdRows().map((c) => c.id) });
    });

    it('임베딩하는 동안 문서가 바뀌었으면 중단한다', async () => {
      mocks.document.findUnique.mockResolvedValue(document);
      mocks.document.updateMany.mockResolvedValue({ count: 0 });
      await expect(reindexSummaryDocument('d1')).rejects.toThrow('문서가 바뀌거나 삭제됨');
      expect(mocks.documentChunk.deleteMany).not.toHaveBeenCalled();
      expect(mocks.upsert).not.toHaveBeenCalled();
    });
  });
});

describe('reindexLongChunkDocument', () => {
  const content = '가나다라마 '.repeat(700).trim();
  const document = { id: 'd1', contentHash: 'h1', updatedAt: new Date('2026-01-01'), title: '제목', content, summary: '- 요약', sourceType: 'RSS_FEED', projectId: null, collectionId: null, url: null };
  const stored = (...chunks: string[]) => {
    mocks.document.findUnique.mockResolvedValue(document);
    mocks.documentChunk.findMany.mockResolvedValue(chunks.map((text, i) => ({ id: `old-${i}`, content: text })));
  };
  beforeEach(() => {
    mocks.embedBatch.mockImplementation(async (texts: string[]) => texts.map(() => [0.1]));
  });

  it('긴 청크가 있는 문서를 1,500자 이하로 다시 나누고 내용은 모두 남긴다', async () => {
    stored(content);
    await expect(reindexLongChunkDocument('d1', 2100)).resolves.toEqual({ status: 'reindexed', chunks: 3 });
    expect(Math.max(...createdText().map((t) => t.length))).toBeLessThanOrEqual(1500);
    expect(createdText().join(' ')).toBe(content);
    expect(mocks.document.update).not.toHaveBeenCalled();
    expect(mocks.deletePoints).toHaveBeenCalledExactlyOnceWith('test', staleFilter('d1', ['old-0']));
  });

  it('긴 청크가 없으면 건너뛴다. 길이는 이모지도 한 글자로 센다', async () => {
    stored('가'.repeat(2100), '😀'.repeat(2100));
    await expect(reindexLongChunkDocument('d1', 2100)).resolves.toEqual({ status: 'skipped', chunks: 0 });
    expectNoWrites();
  });

  it('청크 최대 길이보다 작은 기준은 거부한다', async () => {
    await expect(reindexLongChunkDocument('d1', 1499)).rejects.toThrow('1500 이상');
    expectNoWrites();
  });
});

describe('긴 줄 나누기와 임베딩 실패', () => {
  const item = { sourceId: 's1', sourceType: 'API_INGEST' as const, externalId: 'e1', title: '제목', content: '' };
  const plain = (text: string) => text.replace(/\s/g, '');

  beforeEach(() => {
    mocks.document.findUnique.mockResolvedValue(null);
    mocks.document.create.mockResolvedValue({ id: 'd1' });
    mocks.documentChunk.findMany.mockResolvedValue([{ id: 'old-0', content: '이전 본문' }]);
    mocks.embedBatch.mockImplementation(async (texts: string[]) => texts.map(() => [0.1]));
    mocks.upsert.mockResolvedValue({});
    mocks.deletePoints.mockResolvedValue({});
  });

  it.each([
    ['공백이 있는 긴 줄', `머리말\n${'띄어쓰기가 있는 긴 문장 '.repeat(400)}\n맺음말`, 'API_INGEST' as const],
    ['공백이 없는 긴 줄', `머리말\n${'가나다라마바사'.repeat(700)}\n맺음말`, 'API_INGEST' as const],
    ['이모지만 이어진 긴 줄', `a${'😀'.repeat(2000)}`, 'API_INGEST' as const],
    ['공백만 있는 긴 줄', `머리말\n${' '.repeat(5000)}\n맺음말`, 'API_INGEST' as const],
    ['Oracle 헤더와 EXCEPTION 의 긴 줄', `CREATE OR REPLACE PROCEDURE P_TEST(${'P_ARG IN VARCHAR2,'.repeat(150)}) IS\nBEGIN NULL;\nSELECT 1 INTO V FROM DUAL;\nEXCEPTION ${'WHEN_OTHERS_THEN_NULL;'.repeat(200)}`, 'ORACLE_SCHEMA' as const],
  ])('%s도 1,500자 이하로 나누고 내용을 빠뜨리지 않는다', async (_name, content, sourceType) => {
    await expect(indexItem({ ...item, content, sourceType }, { skipSummary: true })).resolves.toBe('new');
    const chunks = createdText();
    expect(chunks.every((c) => c.length > 0 && c.length <= 1500 && c.isWellFormed())).toBe(true);
    if (sourceType === 'API_INGEST') expect(plain(chunks.join(''))).toBe(plain(content));
  });

  it('공백이 있으면 단어 중간을 자르지 않는다', async () => {
    await indexItem({ ...item, content: 'abcdefghi '.repeat(400) }, { skipSummary: true });
    expect(createdText().length).toBeGreaterThan(1);
    expect(createdText().every((c) => /^(abcdefghi\s?)+$/.test(c))).toBe(true);
  });

  it.each([
    ['임베딩 오류', () => mocks.embedBatch.mockRejectedValue(new Error('Ollama embedBatch error: 400'))],
    ['별칭 임베딩 오류', () => mocks.embedBatch.mockResolvedValueOnce([[0.1]]).mockRejectedValueOnce(new Error('Ollama embedBatch error: 400'))],
    ['임베딩 수 부족', () => mocks.embedBatch.mockResolvedValue([])],
  ])('%s: 갱신하던 문서는 이전 상태로 두고, 새 문서는 만들지 않는다', async (_name, fail) => {
    fail();
    mocks.document.findUnique.mockResolvedValue({ id: 'd1', contentHash: 'old-hash' });
    await expect(indexItem({ ...item, content: '바뀐 본문입니다. 충분히 긴 내용.' }, { skipSummary: true })).rejects.toThrow();
    mocks.embedBatch.mockReset();
    fail();
    mocks.document.findUnique.mockResolvedValue(null);
    await expect(indexItem({ ...item, content: '새 문서 본문입니다. 충분히 긴 내용.' }, { skipSummary: true })).rejects.toThrow();
    expectNoWrites();
  });

  it('이어받은 문서는 임베딩에 성공한 뒤에만 externalId 를 바꾼다', async () => {
    const adopt = { ...item, externalId: 'new-id', content: '바뀐 본문입니다. 충분히 긴 내용.', adoptByTitle: true };
    const options = { skipSummary: true, authorizeDocument: vi.fn() };
    mocks.document.findFirst.mockResolvedValue({ id: 'legacy', externalId: 'old-id', contentHash: 'old-hash' });
    mocks.embedBatch.mockRejectedValueOnce(new Error('Ollama unavailable'));
    await expect(indexItem(adopt, options)).rejects.toThrow('Ollama unavailable');
    expectNoWrites();
    await expect(indexItem(adopt, options)).resolves.toBe('updated');
    expect(mocks.document.update).toHaveBeenCalledExactlyOnceWith({ where: { id: 'legacy' }, data: expect.objectContaining({ externalId: 'new-id' }) });
  });
});
