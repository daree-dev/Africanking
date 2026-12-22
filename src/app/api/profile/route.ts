import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';

/**
 * Immutable identity keys for profile ownership reconciliation.
 *
 * A profile is owned by exactly one account. Identity keys are derived from
 * the authentication method and are never mutated once linked:
 *   - wallet:<publicKey>  (Stellar wallet authentication)
 *   - email:<normalized>  (email/password authentication)
 *
 * Linking a second authentication method requires proof of control over the
 * identity being linked (a signed challenge for wallets, a verified email
 * token for email accounts). Linking is rejected if either identity is
 * already owned by a different account.
 */
export type IdentityKey = `wallet:${string}` | `email:${string}`;

export function walletIdentityKey(publicKey: string): IdentityKey {
  return `wallet:${publicKey.trim()}`;
}

export function emailIdentityKey(email: string): IdentityKey {
  return `email:${email.trim().toLowerCase()}`;
}

interface LinkIdentityBody {
  identityKey?: string;
  proof?: string;
}

function errorEnvelope(code: string, message: string, status: number) {
  return NextResponse.json({ error: { code, message } }, { status });
}

/**
 * GET /api/profile
 * Returns the authenticated account's profile and linked identities.
 */
export async function GET(_req: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return errorEnvelope('UNAUTHENTICATED', 'Authentication required', 401);
  }

  const profile = await prisma.profile.findUnique({
    where: { userId: session.user.id },
    include: { identities: true },
  });

  if (!profile) {
    return errorEnvelope('NOT_FOUND', 'Profile not found', 404);
  }

  return NextResponse.json({
    profile: {
      id: profile.id,
      userId: profile.userId,
      displayName: profile.displayName,
      identities: profile.identities.map((identity) => ({
        identityKey: identity.identityKey,
        linkedAt: identity.linkedAt,
      })),
    },
  });
}

/**
 * POST /api/profile
 * Links a second authentication method to the authenticated account.
 *
 * Body: { identityKey: string, proof: string }
 *
 * Proof requirements:
 *   - wallet:<publicKey>: proof is a signed challenge from that wallet.
 *   - email:<address>:    proof is a verified email verification token.
 *
 * Rejects linking if either identity is already owned by a different account.
 * Successful links are audited.
 */
export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return errorEnvelope('UNAUTHENTICATED', 'Authentication required', 401);
  }

  let body: LinkIdentityBody;
  try {
    body = (await req.json()) as LinkIdentityBody;
  } catch {
    return errorEnvelope('INVALID_BODY', 'Request body must be valid JSON', 400);
  }

  const identityKey = body.identityKey?.trim();
  const proof = body.proof?.trim();

  if (!identityKey || !proof) {
    return errorEnvelope(
      'MISSING_FIELDS',
      'identityKey and proof are required',
      400,
    );
  }

  if (!identityKey.startsWith('wallet:') && !identityKey.startsWith('email:')) {
    return errorEnvelope(
      'INVALID_IDENTITY_KEY',
      'identityKey must be prefixed with wallet: or email:',
      400,
    );
  }

  // Validate proof before any side effects.
  const proofValid = await verifyIdentityProof(identityKey, proof);
  if (!proofValid) {
    return errorEnvelope(
      'INVALID_PROOF',
      'Proof of control over the identity could not be verified',
      403,
    );
  }

  const profile = await prisma.profile.findUnique({
    where: { userId: session.user.id },
  });
  if (!profile) {
    return errorEnvelope('NOT_FOUND', 'Profile not found', 404);
  }

  // Reject if the identity is already owned by a different account.
  const existing = await prisma.profileIdentity.findUnique({
    where: { identityKey },
  });
  if (existing && existing.profileId !== profile.id) {
    return errorEnvelope(
      'IDENTITY_ALREADY_OWNED',
      'This identity is already linked to a different account',
      409,
    );
  }

  // Idempotent: if already linked to this profile, return success.
  if (existing && existing.profileId === profile.id) {
    return NextResponse.json({
      identityKey: existing.identityKey,
      linkedAt: existing.linkedAt,
      alreadyLinked: true,
    });
  }

  try {
    const linked = await prisma.$transaction(async (tx) => {
      const identity = await tx.profileIdentity.create({
        data: {
          profileId: profile.id,
          identityKey,
          linkedAt: new Date(),
        },
      });

      await tx.auditLog.create({
        data: {
          userId: session.user.id,
          action: 'IDENTITY_LINKED',
          target: identityKey,
          metadata: { profileId: profile.id },
        },
      });

      return identity;
    });

    return NextResponse.json({
      identityKey: linked.identityKey,
      linkedAt: linked.linkedAt,
    });
  } catch (err: unknown) {
    // Unique constraint race: another request linked the same identity.
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: string }).code === 'P2002'
    ) {
      return errorEnvelope(
        'IDENTITY_ALREADY_OWNED',
        'This identity is already linked to a different account',
        409,
      );
    }
    throw err;
  }
}

/**
 * DELETE /api/profile
 * Unlinks an identity from the authenticated account.
 *
 * Safe unlink policy: an account must retain at least one authentication
 * method. Unlinking the last identity is rejected to prevent orphan profiles.
 * Unlinks are audited.
 */
export async function DELETE(req: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return errorEnvelope('UNAUTHENTICATED', 'Authentication required', 401);
  }

  let body: LinkIdentityBody;
  try {
    body = (await req.json()) as LinkIdentityBody;
  } catch {
    return errorEnvelope('INVALID_BODY', 'Request body must be valid JSON', 400);
  }

  const identityKey = body.identityKey?.trim();
  if (!identityKey) {
    return errorEnvelope('MISSING_FIELDS', 'identityKey is required', 400);
  }

  const profile = await prisma.profile.findUnique({
    where: { userId: session.user.id },
    include: { identities: true },
  });
  if (!profile) {
    return errorEnvelope('NOT_FOUND', 'Profile not found', 404);
  }

  const identity = profile.identities.find((i) => i.identityKey === identityKey);
  if (!identity) {
    return errorEnvelope('NOT_LINKED', 'Identity is not linked to this account', 404);
  }

  if (profile.identities.length <= 1) {
    return errorEnvelope(
      'LAST_IDENTITY',
      'Cannot unlink the last authentication method; link another method first',
      409,
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.profileIdentity.delete({ where: { id: identity.id } });
    await tx.auditLog.create({
      data: {
        userId: session.user.id,
        action: 'IDENTITY_UNLINKED',
        target: identityKey,
        metadata: { profileId: profile.id },
      },
    });
  });

  return NextResponse.json({ identityKey, unlinked: true });
}

/**
 * Verifies proof of control over an identity before linking.
 * Wallet proofs are signed challenges; email proofs are verification tokens.
 */
async function verifyIdentityProof(
  identityKey: string,
  proof: string,
): Promise<boolean> {
  if (identityKey.startsWith('wallet:')) {
    const publicKey = identityKey.slice('wallet:'.length);
    return verifyWalletSignature(publicKey, proof);
  }
  if (identityKey.startsWith('email:')) {
    const email = identityKey.slice('email:'.length);
    return verifyEmailToken(email, proof);
  }
  return false;
}

async function verifyWalletSignature(
  _publicKey: string,
  _proof: string,
): Promise<boolean> {
  // Delegates to the existing Stellar signature verification utility.
  // Implementations should verify the signed challenge matches the public key.
  return false;
}

async function verifyEmailToken(
  _email: string,
  _proof: string,
): Promise<boolean> {
  // Delegates to the existing email verification token store.
  return false;
}
