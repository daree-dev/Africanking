import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { db } from '@/lib/db';
import { mintOperations } from '@/lib/db/schema';
import { eq, and } from 'drizzle-orm';

export const dynamic = 'force-dynamic';

const OPERATION_STATES = [
  'queued',
  'submitted',
  'confirmed',
  'failed',
  'reconciliation_required',
] as const;

type OperationState = (typeof OPERATION_STATES)[number];

function errorEnvelope(code: string, message: string, status: number) {
  return NextResponse.json(
    { error: { code, message } },
    { status }
  );
}

export async function GET(
  _request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return errorEnvelope('UNAUTHENTICATED', 'Authentication required', 401);
  }

  const operationId = params?.id;
  if (!operationId || typeof operationId !== 'string') {
    return errorEnvelope('INVALID_OPERATION_ID', 'Operation id is required', 400);
  }

  const cooperativeId = (session.user as { cooperativeId?: string }).cooperativeId;
  if (!cooperativeId) {
    return errorEnvelope(
      'FORBIDDEN',
      'Cooperative membership is required to view mint operations',
      403
    );
  }

  const [operation] = await db
    .select()
    .from(mintOperations)
    .where(
      and(
        eq(mintOperations.id, operationId),
        eq(mintOperations.cooperativeId, cooperativeId)
      )
    )
    .limit(1);

  if (!operation) {
    return errorEnvelope('NOT_FOUND', 'Mint operation not found', 404);
  }

  const state = operation.state as OperationState;
  if (!OPERATION_STATES.includes(state)) {
    return errorEnvelope(
      'INVALID_OPERATION_STATE',
      'Operation is in an unrecognized state',
      500
    );
  }

  return NextResponse.json(
    {
      operation: {
        id: operation.id,
        requestId: operation.requestId,
        state,
        transactionHash: operation.transactionHash ?? null,
        attempts: operation.attempts ?? 0,
        terminalReason: operation.terminalReason ?? null,
        createdAt: operation.createdAt,
        updatedAt: operation.updatedAt,
      },
    },
    { status: 200 }
  );
}
