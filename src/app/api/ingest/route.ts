import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateRequest, requireRole, AuthError } from '@/lib/api-auth';
import { indexItem } from '@/lib/rag/indexer';
import { embedImage } from '@/lib/rag/embedding';
import { createHash } from 'crypto';
import { writeFile, mkdir } from 'fs/promises';
import path from 'path';
import { rateLimitMiddleware } from '@/middleware/rate-limit';

const rateLimit = rateLimitMiddleware({ limit: 1000, windowMs: 60000 });

// API를 통한 수집을 위한 가상 소스 찾기/생성 (projectId별 분리)
async function getApiIngestSource(projectId?: string): Promise<string> {
  const existing = await prisma.collectorSource.findFirst({
    where: { type: 'API_INGEST', projectId: projectId ?? null },
  });

  if (existing) return existing.id;

  const source = await prisma.collectorSource.create({
    data: {
      name: projectId ? `API Ingest (${projectId})` : 'API Ingest',
      type: 'API_INGEST',
      enabled: true,
      config: {},
      projectId,
    },
  });

  return source.id;
}

async function handler(request: NextRequest) {
  try {
    const user = requireRole(await authenticateRequest(request), 'ADMIN', 'MEMBER');

    const contentType = request.headers.get('content-type') || '';

    if (contentType.includes('multipart/form-data')) {
      return await handleImageIngest(request, user.userId);
    }

    return await handleTextIngest(request, user.userId);
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json(
        { success: false, error: { message: error.message, code: 'AUTH_ERROR' } },
        { status: error.statusCode }
      );
    }
    console.error('Ingest error:', error);
    return NextResponse.json(
      { success: false, error: { message: '수집 처리 중 오류가 발생했습니다.', code: 'INTERNAL_ERROR' } },
      { status: 500 }
    );
  }
}

export const POST = rateLimit(handler);

async function assertCollectionAccess(collectionId: string | null | undefined, userId: string) {
  if (!collectionId) return;
  const collection = await prisma.collection.findUnique({ where: { id: collectionId } });
  if (!collection || (collection.ownerId !== userId && collection.visibility === 'PRIVATE')) {
    throw new AuthError('컬렉션에 접근할 수 없습니다.', 403);
  }
}

async function handleTextIngest(request: NextRequest, userId: string) {
  const {
    title,
    content,
    url,
    tags,
    collectionId,
    projectId,
    metadata,
    externalId: givenExternalId,
    adoptByTitle,
    adoptByUrl,
    skipSummary,
  } = await request.json();

  if (!title || !content) {
    return NextResponse.json(
      { success: false, error: { message: 'title과 content가 필요합니다.', code: 'MISSING_FIELDS' } },
      { status: 400 }
    );
  }

  // collectionId 접근 권한 확인
  if (collectionId) {
    const collection = await prisma.collection.findUnique({ where: { id: collectionId } });
    if (!collection || (collection.ownerId !== userId && collection.visibility === 'PRIVATE')) {
      return NextResponse.json(
        { success: false, error: { message: '컬렉션에 접근할 수 없습니다.', code: 'FORBIDDEN' } },
        { status: 403 }
      );
    }
  }

  const sourceId = await getApiIngestSource(projectId);
  // 안정 externalId (LAZ-780): 호출자가 준 externalId > url 해시 > (레거시) title+시각.
  // 레거시 방식은 매 호출 유니크라 같은 문서가 ingest 마다 새 문서로 누적됐다(위키 재수집 중복의 원인).
  const externalId =
    typeof givenExternalId === 'string' && givenExternalId.trim()
      ? givenExternalId.trim().slice(0, 500)
      : url
        ? createHash('sha256').update(`url:${url}`).digest('hex').slice(0, 32)
        : createHash('sha256').update(`${title}:${Date.now()}`).digest('hex').slice(0, 32);

  const result = await indexItem({
    sourceId,
    sourceType: 'API_INGEST',
    externalId,
    url,
    title,
    content,
    tags: tags || [],
    metadata: metadata || {},
    collectionId,
    projectId,
    adoptByTitle: adoptByTitle === true,
    adoptByUrl: adoptByUrl === true,
  }, {
    // 외부 LLM으로 본문을 보내면 안 되는 문서는 요약 없이 본문 그대로 청크·임베딩한다
    skipSummary: skipSummary === true,
    authorizeDocument: async (document) => {
      if (document.projectId !== (projectId ?? null)) throw new AuthError('프로젝트에 접근할 수 없습니다.', 403);
      await assertCollectionAccess(document.collectionId, userId);
    },
  });

  return NextResponse.json({ success: true, data: { status: result, externalId } }, { status: 201 });
}

async function handleImageIngest(request: NextRequest, userId: string) {
  const formData = await request.formData();
  const file = formData.get('file') as File | null;
  const title = formData.get('title') as string;
  const collectionId = formData.get('collectionId') as string | null;
  const projectId = formData.get('projectId') as string | null;
  const tagsRaw = formData.get('tags') as string | null;

  if (!file || !title) {
    return NextResponse.json(
      { success: false, error: { message: 'file과 title이 필요합니다.', code: 'MISSING_FIELDS' } },
      { status: 400 }
    );
  }

  // collectionId 접근 권한 확인
  if (collectionId) {
    const collection = await prisma.collection.findUnique({ where: { id: collectionId } });
    if (!collection || (collection.ownerId !== userId && collection.visibility === 'PRIVATE')) {
      return NextResponse.json(
        { success: false, error: { message: '컬렉션에 접근할 수 없습니다.', code: 'FORBIDDEN' } },
        { status: 403 }
      );
    }
  }

  // 파일 저장
  const uploadsDir = path.join(process.cwd(), 'uploads');
  await mkdir(uploadsDir, { recursive: true });

  const buffer = Buffer.from(await file.arrayBuffer());
  const ext = path.extname(file.name) || '.png';
  const fileName = `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`;
  const filePath = path.join(uploadsDir, fileName);
  await writeFile(filePath, buffer);

  const sourceId = await getApiIngestSource(projectId ?? undefined);
  const contentHash = createHash('sha256').update(buffer).digest('hex');

  // Document 생성
  const doc = await prisma.document.create({
    data: {
      sourceId,
      sourceType: 'API_INGEST',
      contentType: 'IMAGE',
      externalId: contentHash.slice(0, 32),
      title,
      content: `[Image: ${file.name}]`,
      contentHash,
      collectionId,
      projectId,
      tags: tagsRaw ? tagsRaw.split(',').map((t) => t.trim()) : [],
      metadata: { fileName: file.name, filePath, mimeType: file.type, size: file.size },
    },
  });

  // 이미지 임베딩 생성
  const embedding = await embedImage(filePath);

  // 단일 청크로 저장
  const chunk = await prisma.documentChunk.create({
    data: {
      documentId: doc.id,
      content: `[Image: ${title}]`,
      chunkIndex: 0,
      tokenCount: 0,
    },
  });

  // 이미지 임베딩은 Gemini 3072d — 별도 Qdrant 컬렉션 필요 (TODO)
  const vectorStr = `[${embedding.join(',')}]`;
  await prisma.$executeRawUnsafe(
    `UPDATE document_chunks SET embedding = $1::vector WHERE id = $2::uuid`,
    vectorStr,
    chunk.id
  );

  return NextResponse.json(
    { success: true, data: { documentId: doc.id, status: 'new' } },
    { status: 201 }
  );
}
