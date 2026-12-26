import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn(), scroll: vi.fn() }));
vi.mock('@/lib/qdrant', () => ({
  getQdrantClient: () => ({ query: mocks.query, scroll: mocks.scroll }), getCollectionName: () => 'test', textToSparse: () => ({ indices: [], values: [] }),
}));
vi.mock('./embedding', () => ({ getEmbeddingProvider: () => ({ embed: async () => [0.1] }) }));
import { limitPerDocument, searchSimilar } from './search';

const point = (id: string, documentId?: string) => ({ id, score: 1, payload: { document_id: documentId, title: '제목', content: `본문 조각 ${id} 내용입니다.` } });
const ids = (points: { id: string | number }[]) => points.map((p) => p.id);

describe('limitPerDocument', () => {
  it('순위를 지키면서 한 문서의 조각을 제한한다', () => {
    const points = [point('a1', 'A'), point('a2', 'A'), point('b1', 'B'), point('a3', 'A'), point('a4', 'A'), point('c1', 'C')];
    expect(ids(limitPerDocument(points, 5, 3))).toEqual(['a1', 'a2', 'b1', 'a3', 'c1']);
  });

  it('문서가 적어 자리가 남으면 제한 때문에 빠진 조각으로 채운다', () => {
    const points = ['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => point(id, 'A'));
    expect(ids(limitPerDocument([...points, point('b1', 'B')], 6, 2))).toEqual(['a1', 'a2', 'b1', 'a3', 'a4', 'a5']);
  });

  it('document_id 가 없는 옛 포인트는 서로 다른 문서로 센다', () => {
    expect(ids(limitPerDocument([point('x'), point('y'), point('z')], 3, 1))).toEqual(['x', 'y', 'z']);
  });
});

describe('searchSimilar 재순위 후보', () => {
  let sent: string[];
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      sent = JSON.parse(init.body).documents;
      return { ok: true, json: async () => ({ results: sent.map((_, index) => ({ index, score: 0.9 })) }) };
    }));
  });

  it('긴 문서가 앞자리를 모두 차지해도 다른 문서를 재순위에 넘긴다', async () => {
    mocks.query.mockResolvedValue({ points: [...Array.from({ length: 30 }, (_, i) => point(`long${i}`, 'L')), ...Array.from({ length: 30 }, (_, i) => point(`s${i}`, `S${i}`))] });
    await searchSimilar('질문', { limit: 10 });
    expect(sent).toHaveLength(20);
    expect(sent.filter((d) => d.includes('long'))).toHaveLength(3);
  });

  it('limit 이 커도 재순위 후보는 55개를 넘지 않는다', async () => {
    mocks.query.mockResolvedValue({ points: Array.from({ length: 170 }, (_, i) => point(`p${i}`, `D${i}`)) });
    await searchSimilar('질문', { limit: 100 });
    expect(sent).toHaveLength(55);
  });

  it('재순위가 제한 시간을 넘기면 hybrid 순서로 응답한다', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new DOMException('timeout', 'TimeoutError')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { signal: AbortSignal }) => { init.signal.throwIfAborted(); }));
    mocks.query.mockResolvedValue({ points: [point('a', 'A'), point('b', 'B')] });
    await expect(searchSimilar('질문', { limit: 5 })).resolves.toMatchObject([{ chunkId: 'a' }, { chunkId: 'b' }]);
    expect(timeout).toHaveBeenCalledWith(25_000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('25000ms 초과'));
  });
});
