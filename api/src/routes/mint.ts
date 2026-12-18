import { Router, Request, Response } from 'express';
import crypto from 'crypto';

/**
 * Evidence reference format (privacy-reviewed, non-identifying):
 *   ev1:<sha256-hex>
 *
 * - `ev1` is the format/version tag. Bump to `ev2` for any breaking change to
 *   the hashed payload shape or hash algorithm.
 * - The digest is SHA-256 over a canonical, newline-delimited payload binding
 *   the evidence to a cooperative, a billing period, and an operation ID:
 *
 *     ev1\n<cooperativeId>\n<period>\n<operationId>
 *
 * - Only the digest is written on-chain. Raw meter readings, member names,
 *   emails, and any other personal identifiers stay off-chain; the on-chain
 *   reference is a pointer that reviewers resolve against the off-chain store.
 */
export const EVIDENCE_REF_VERSION = 'ev1';

export interface EvidenceReferenceInput {
  cooperativeId: string;
  period: string;
  operationId: string;
}

export function buildEvidenceReference(input: EvidenceReferenceInput): string {
  const { cooperativeId, period, operationId } = input;
  if (!cooperativeId || !period || !operationId) {
    throw new Error('cooperativeId, period, and operationId are required');
  }
  const payload = [EVIDENCE_REF_VERSION, cooperativeId, period, operationId].join('\n');
  const digest = crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
  return `${EVIDENCE_REF_VERSION}:${digest}`;
}

const router = Router();

interface MintRequestBody {
  cooperativeId?: string;
  period?: string;
  operationId?: string;
  amount?: string;
}

router.post('/mint', (req: Request, res: Response) => {
  const { cooperativeId, period, operationId, amount } = (req.body ?? {}) as MintRequestBody;

  if (!cooperativeId || !period || !operationId) {
    return res.status(400).json({
      error: 'cooperativeId, period, and operationId are required',
    });
  }

  const evidenceRef = buildEvidenceReference({ cooperativeId, period, operationId });

  // The mint flow forwards only the non-identifying evidence reference and the
  // bound identifiers to the contract; raw readings and personal data are
  // never included in the on-chain payload.
  return res.status(200).json({
    cooperativeId,
    period,
    operationId,
    amount,
    evidenceRef,
    evidenceRefVersion: EVIDENCE_REF_VERSION,
  });
});

export default router;
