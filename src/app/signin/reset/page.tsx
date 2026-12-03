import { Suspense } from 'react';
import type { Metadata } from 'next';
import { ResetPasswordPage } from './ResetPasswordPage';

export const metadata: Metadata = {
  title: 'Reset your password',
  description: 'Set a new password with a code from the shop.',
  robots: { index: false, follow: false },
};

/** `useSearchParams` (for `?next=`) needs a Suspense boundary. */
export default function Page() {
  return (
    <Suspense fallback={<div className="container-page py-12" />}>
      <ResetPasswordPage />
    </Suspense>
  );
}
