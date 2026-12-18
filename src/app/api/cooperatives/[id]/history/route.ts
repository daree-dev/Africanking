import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';

export const dynamic = 'force-dynamic';

/**
 * Read-only cooperative-scoped indexed Soroban event history.
 *
 * Returns events persisted by the Stellar event indexer for the given
 * cooperative, ordered by ledger sequence and event index. Supports
 * cursor-based pagination via `afterLedger` / `afterEventIndex` and
 * optional filtering by event type.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const cooperativeId = params.id;
    if (!cooperativeId) {
      return NextResponse.json(
        { error: 'Cooperative ID is required' },
        { status: 400 }
      );
    }

    // Tenant isolation: verify the authenticated user belongs to this cooperative.
    const membership = await prisma.cooperativeMember.findFirst({
      where: {
        cooperativeId,
        userId: session.user.id,
      },
      select: { id: true },
    });

    if (!membership) {
      return NextResponse.json(
        { error: 'Forbidden: not a member of this cooperative' },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(request.url);
    const limitParam = Number(searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(limitParam)
      ? Math.min(Math.max(Math.trunc(limitParam), 1), 200)
      : 50;
    const eventType = searchParams.get('eventType') ?? undefined;
    const afterLedgerParam = searchParams.get('afterLedger');
    const afterEventIndexParam = searchParams.get('afterEventIndex');

    const afterLedger =
      afterLedgerParam !== null && afterLedgerParam !== ''
        ? Number(afterLedgerParam)
        : undefined;
    const afterEventIndex =
      afterEventIndexParam !== null && afterEventIndexParam !== ''
        ? Number(afterEventIndexParam)
        : undefined;

    if (
      (afterLedger !== undefined && !Number.isFinite(afterLedger)) ||
      (afterEventIndex !== undefined && !Number.isFinite(afterEventIndex))
    ) {
      return NextResponse.json(
        { error: 'Invalid pagination cursor' },
        { status: 400 }
      );
    }

    const where: Record<string, unknown> = { cooperativeId };
    if (eventType) {
      where.eventType = eventType;
    }
    if (afterLedger !== undefined) {
      where.OR = [
        { ledgerSequence: { gt: afterLedger } },
        {
          ledgerSequence: afterLedger,
          eventIndex: { gt: afterEventIndex ?? -1 },
        },
      ];
    }

    const events = await prisma.stellarContractEvent.findMany({
      where,
      orderBy: [{ ledgerSequence: 'asc' }, { eventIndex: 'asc' }],
      take: limit + 1,
      select: {
        id: true,
        network: true,
        contractId: true,
        ledgerSequence: true,
        transactionHash: true,
        eventIndex: true,
        eventType: true,
        topic: true,
        value: true,
        confirmedAt: true,
        createdAt: true,
      },
    });

    const hasMore = events.length > limit;
    const page = hasMore ? events.slice(0, limit) : events;
    const last = page[page.length - 1];

    return NextResponse.json({
      cooperativeId,
      events: page,
      pagination: {
        limit,
        hasMore,
        nextCursor: hasMore && last
          ? {
              afterLedger: last.ledgerSequence,
              afterEventIndex: last.eventIndex,
            }
          : null,
      },
    });
  } catch (error) {
    console.error('Error fetching cooperative event history:', error);
    return NextResponse.json(
      { error: 'Failed to fetch cooperative event history' },
      { status: 500 }
    );
  }
}
