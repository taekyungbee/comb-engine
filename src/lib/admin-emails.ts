/** ADMIN_EMAILS(쉼표 구분)를 비교용 목록으로 바꾼다. 비어 있으면 아무도 허용하지 않는다. */
export function parseAdminEmails(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isAdminEmail(
  email: string | null | undefined,
  raw: string | undefined = process.env.ADMIN_EMAILS,
): boolean {
  return !!email && parseAdminEmails(raw).has(email.trim().toLowerCase());
}

/** Google이 소유를 확인한(email_verified) 관리자 이메일일 때만 true. */
export function isVerifiedAdminLogin(
  provider: string | undefined,
  profile: { email?: string | null; email_verified?: boolean | null } | undefined,
  raw: string | undefined = process.env.ADMIN_EMAILS,
): boolean {
  return provider === 'google' && profile?.email_verified === true && isAdminEmail(profile.email, raw);
}
