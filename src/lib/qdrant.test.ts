import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 연결마다 요청 하나에만 응답하고, 같은 연결로 요청이 또 오면 응답 없이 끊는다(유휴 연결을 닫는 순간 재사용한 상황) */
describe('getQdrantClient 연결 재사용', () => {
  let server: Server;
  let reused = 0;

  beforeEach(async () => {
    reused = 0;
    server = createServer((socket) => {
      let requests = 0;
      socket.on('error', () => {});
      socket.on('data', () => {
        if (++requests > 1) { reused++; socket.destroy(); return; }
        const body = JSON.stringify({ result: { count: 1 }, status: 'ok', time: 0 });
        socket.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('QDRANT_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.resetModules();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    server.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('요청마다 새 연결을 써서 서버가 닫은 연결로 보내지 않는다', async () => {
    const { getQdrantClient } = await import('./qdrant');
    for (let i = 0; i < 5; i++) {
      await expect(getQdrantClient().count('test')).resolves.toEqual({ count: 1 });
    }
    expect(reused).toBe(0);
  });
});
