import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), count: vi.fn(), update: vi.fn() },
  config: {} as Record<string, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
}));
vi.mock('@/lib/prisma', () => ({ prisma: { user: mocks.user } }));
vi.mock('@auth/prisma-adapter', () => ({ PrismaAdapter: () => ({}) }));
vi.mock('next-auth/providers/google', () => ({ default: () => ({ id: 'google' }) }));
vi.mock('next-auth', () => ({
  default: (config: Record<string, unknown>) => {
    mocks.config = config;
    return { handlers: {}, signIn: vi.fn(), signOut: vi.fn(), auth: vi.fn() };
  },
}));
import './auth';

const signIn = (profile: object, provider = 'google') =>
  mocks.config.callbacks.signIn({ user: { id: 'new-id' }, account: { provider }, profile });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('ADMIN_EMAILS', 'admin@example.com, Second@Example.com');
  mocks.user.findUnique.mockResolvedValue(null);
  mocks.user.count.mockResolvedValue(1);
});

describe('signIn', () => {
  it('ADMIN_EMAILS에 있고 인증된 이메일은 허용한다(대소문자 무시)', async () => {
    expect(await signIn({ email: 'admin@example.com', email_verified: true })).toBe(true);
    expect(await signIn({ email: 'SECOND@example.com', email_verified: true })).toBe(true);
  });

  it.each([
    ['목록에 없는 이메일', { email: 'other@example.com', email_verified: true }, 'google'],
    ['비슷한 이메일', { email: 'admin@example.com.evil.com', email_verified: true }, 'google'],
    ['인증되지 않은 이메일', { email: 'admin@example.com', email_verified: false }, 'google'],
    ['인증 여부가 없는 응답', { email: 'admin@example.com' }, 'google'],
    ['Google이 아닌 로그인', { email: 'admin@example.com', email_verified: true }, 'github'],
  ])('%s은 차단한다', async (_name, profile, provider) => {
    expect(await signIn(profile, provider)).toBe('/login?error=closed');
  });

  it('ADMIN_EMAILS가 비어 있으면 신규 계정을 모두 차단한다', async () => {
    vi.stubEnv('ADMIN_EMAILS', '');
    expect(await signIn({ email: 'admin@example.com', email_verified: true })).toBe('/login?error=closed');
    expect(await signIn({ email: '', email_verified: true })).toBe('/login?error=closed');
  });

  it('이미 등록된 사용자는 그대로 허용한다', async () => {
    mocks.user.findUnique.mockResolvedValue({ id: 'new-id' });
    expect(await signIn({ email: 'other@example.com', email_verified: true })).toBe(true);
  });
});

describe('createUser', () => {
  const create = (email: string) => mocks.config.events.createUser({ user: { id: 'u2', email } });

  it('기존 사용자가 있어도 ADMIN_EMAILS 계정은 ADMIN으로 등록한다', async () => {
    mocks.user.count.mockResolvedValue(2);
    await create('admin@example.com');
    expect(mocks.user.update).toHaveBeenCalledWith({ where: { id: 'u2' }, data: { role: 'ADMIN' } });
  });

  it('목록에 없는 두 번째 계정에는 ADMIN을 주지 않는다', async () => {
    mocks.user.count.mockResolvedValue(2);
    await create('other@example.com');
    expect(mocks.user.update).not.toHaveBeenCalled();
  });
});
