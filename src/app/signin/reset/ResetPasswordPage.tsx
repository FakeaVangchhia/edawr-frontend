'use client';

/**
 * Set a new password with a one-time code.
 *
 * The code comes from one of two places, and this one form takes either:
 *
 *   - **The shop.** An Admin finds the account in the console, checks it is
 *     really the customer, and reads out an eight-digit code. This is the only
 *     route today.
 *   - **A text.** "Text me a code" appears only when `/api/store/config` says
 *     `password_reset_by_sms` — false until the store has an SMS provider. Until
 *     then the page says where to get a code instead of offering a button that
 *     would answer 503.
 *
 * A code works once and is good for five wrong tries; the server counts them,
 * not this page. On success the server answers with a session, exactly as
 * sign-in does, and every other device is signed out.
 */

import { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { ApiError, NetworkError } from '@/lib/api';
import { requestPasswordResetCode, resetPassword } from '@/lib/customer-api';
import { PASSWORD_HINT, passwordProblem } from '@/lib/password';
import { saveProfile } from '@/lib/profile';
import { safeNext } from '@/lib/redirect';
import { digitsOf, resetCodeProblem } from '@/lib/reset-code';
import { saveSession } from '@/lib/session';
import { isValidIndianMobile } from '@/lib/validation';
import { useStoreConfig } from '@/hooks/useStoreData';
import { AuthError, AuthShell, AuthSwitchLink } from '@/components/auth/AuthShell';
import { TextField } from '@/components/ui/TextField';

type FieldErrors = { phone?: string; code?: string; password?: string };

const PHONE_PROBLEM = 'Enter a 10-digit mobile number.';

/** The server's sentence when there is one; ours when there is not. */
function messageFor(error: unknown, fallback: string): string {
  return error instanceof ApiError || error instanceof NetworkError ? error.message : fallback;
}

export function ResetPasswordPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const next = safeNext(searchParams.get('next'));

  // Null while loading, which reads as "no SMS" — the shop route is always
  // true, so it is the safe thing to show first.
  const config = useStoreConfig();
  const bySms = Boolean(config?.password_reset_by_sms);

  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [failure, setFailure] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [sending, setSending] = useState(false);
  const [textedTo, setTextedTo] = useState('');

  async function sendCode() {
    setFailure('');
    if (!isValidIndianMobile(phone)) {
      setErrors({ phone: PHONE_PROBLEM });
      return;
    }
    setErrors({});
    setSending(true);
    try {
      await requestPasswordResetCode(phone.trim());
      setTextedTo(phone.trim());
    } catch (error) {
      setFailure(messageFor(error, 'Could not send a code. Try again in a moment.'));
    } finally {
      setSending(false);
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setFailure('');

    const found: FieldErrors = {};
    if (!isValidIndianMobile(phone)) found.phone = PHONE_PROBLEM;
    const codeIssue = resetCodeProblem(code);
    if (codeIssue) found.code = codeIssue;
    const passwordIssue = passwordProblem(password, phone);
    if (passwordIssue) found.password = passwordIssue;
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    setSubmitting(true);
    try {
      const session = await resetPassword({
        phone: phone.trim(),
        code: digitsOf(code),
        newPassword: password,
      });
      saveSession(session);
      saveProfile({ name: session.name, phone: session.phone });
      toast.success('Password changed. You are signed in.');
      router.push(next);
    } catch (error) {
      setFailure(messageFor(error, 'Could not reset your password. Try again in a moment.'));
    } finally {
      setSubmitting(false);
    }
  }

  const busy = submitting || sending;

  return (
    <AuthShell
      title="Reset your password"
      subtitle={
        bySms
          ? 'We will text a code to your number. Enter it here with a new password.'
          : 'Get a reset code from the shop, then choose a new password here.'
      }
      footer={
        <AuthSwitchLink
          href={`/signin?next=${encodeURIComponent(next)}`}
          prompt="Remembered it?"
          action="Sign in"
        />
      }
    >
      {!bySms ? (
        <div className="mb-5 rounded-2xl border border-border bg-background px-4 py-3 text-sm">
          <p className="font-medium">How to get a code</p>
          <p className="mt-1 text-muted-foreground">
            Call or visit the shop and ask for a password reset code. We will check it is
            you, then give you an 8-digit code. It works once, for 30 minutes.
          </p>
        </div>
      ) : null}

      <form onSubmit={submit} noValidate>
        <div className="space-y-4">
          <div>
            <TextField
              surface="background"
              id="phone"
              label="Mobile number"
              value={phone}
              onChange={setPhone}
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder="98123 45678"
              hint="The number on your account."
              error={errors.phone}
              disabled={busy}
            />
            {bySms ? (
              <div className="mt-2">
                <button
                  type="button"
                  onClick={sendCode}
                  disabled={busy}
                  className="h-10 rounded-2xl border border-border px-4 text-sm font-medium transition-opacity disabled:opacity-60"
                >
                  {sending ? 'Sending…' : textedTo ? 'Text me another code' : 'Text me a code'}
                </button>
                {textedTo ? (
                  <p role="status" className="mt-2 text-xs text-muted-foreground">
                    If {textedTo} has an account, a code is on its way. It can take a minute.
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>

          <TextField
            surface="background"
            id="code"
            label="Reset code"
            value={code}
            onChange={setCode}
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="1234 5678"
            error={errors.code}
            disabled={busy}
          />
          <TextField
            surface="background"
            id="password"
            label="New password"
            value={password}
            onChange={setPassword}
            type="password"
            autoComplete="new-password"
            hint={PASSWORD_HINT}
            error={errors.password}
            disabled={busy}
          />
        </div>

        <AuthError message={failure} />

        <button
          type="submit"
          disabled={busy}
          className="mt-6 h-12 w-full rounded-2xl bg-primary text-sm font-medium text-primary-foreground transition-opacity disabled:opacity-60"
        >
          {submitting ? 'Saving…' : 'Set new password'}
        </button>

        <p className="mt-4 text-xs text-muted-foreground">
          Using the code signs you out on every other phone or laptop.
        </p>
      </form>
    </AuthShell>
  );
}
