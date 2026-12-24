import BridgeSignInClient from '@/components/bridge/BridgeSignInClient';
import { resolveSignInFallbackUrl } from '@/lib/bridge/auth-redirect';
import { getSignedInClerkEmailHint } from '@/lib/bridge/server-auth';
import { isBridgeStagingOrPreviewDeployment } from '@/lib/bridge/staging-guard';

export const dynamic = 'force-dynamic';

export default async function SignInPage({
  searchParams,
}: {
  searchParams?: { redirect_url?: string };
}) {
  const isStaging = isBridgeStagingOrPreviewDeployment(process.env);
  const fallbackRedirectUrl = resolveSignInFallbackUrl(isStaging);
  const initialSignedInEmail = await getSignedInClerkEmailHint();

  return (
    <BridgeSignInClient
      isStaging={isStaging}
      fallbackRedirectUrl={fallbackRedirectUrl}
      rawRedirectUrl={searchParams?.redirect_url ?? null}
      initialSignedInEmail={initialSignedInEmail}
    />
  );
}
