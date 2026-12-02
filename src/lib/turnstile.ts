import { AppError } from '../errors.js';

interface TurnstileResult {
  success: boolean;
  'error-codes'?: string[];
}

export async function verifyTurnstile(secretKey: string, token: string, remoteIp?: string): Promise<void> {
  const body = new URLSearchParams({ secret: secretKey, response: token });
  if (remoteIp) body.append('remoteip', remoteIp);

  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body,
  });

  if (!res.ok) throw new AppError('INTERNAL', 'Turnstile verification service unavailable');

  const data = (await res.json()) as TurnstileResult;
  if (!data.success) {
    throw new AppError('FORBIDDEN', 'Bot verification failed', { codes: data['error-codes'] });
  }
}
