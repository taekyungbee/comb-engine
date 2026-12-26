import { QdrantClient } from '@qdrant/js-client-rest';

const QDRANT_URL = process.env.QDRANT_URL || 'http://192.168.0.67:6333';
const COLLECTION = process.env.QDRANT_COLLECTION || 'rag_production';

let client: QdrantClient | null = null;

export function getQdrantClient(): QdrantClient {
  if (!client) {
    // Qdrant 는 유휴 연결을 5초쯤 뒤에 닫는데 클라이언트는 10초까지 재사용한다. 닫히는 순간에 보낸 요청이 실패하므로
    // 요청마다 새 연결을 쓴다 (LAZ-1118). 클라이언트에 유휴 시간을 바꾸는 옵션이 없어 헤더로 지정한다
    client = new QdrantClient({ url: QDRANT_URL, headers: { connection: 'close' } });
  }
  return client;
}

export function getCollectionName(): string {
  return COLLECTION;
}

/** 텍스트 → sparse vector (TF 기반) */
export function textToSparse(text: string): { indices: number[]; values: number[] } {
  const words = text.toLowerCase().split(/[\s.,;:!?()[\]{}"'/\\]+/);
  const tf = new Map<number, number>();

  for (const w of words) {
    if (w.length < 2) continue;
    // 간단한 해시 함수로 인덱스 생성 (vocab 관리 불필요)
    let hash = 0;
    for (let i = 0; i < w.length; i++) {
      hash = ((hash << 5) - hash + w.charCodeAt(i)) & 0x7fffffff;
    }
    const idx = hash % 1000000; // 100만 범위
    tf.set(idx, (tf.get(idx) || 0) + 1);
  }

  const maxTf = Math.max(...tf.values(), 1);
  const indices = [...tf.keys()];
  const values = indices.map((i) => (tf.get(i) || 0) / maxTf);

  return { indices, values };
}
