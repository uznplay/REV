import { NextResponse } from 'next/server';
import { approveProposal, rejectProposal } from '@/lib/supabase';

export const dynamic = 'force-dynamic';

export async function POST(request, context) {
  try {
    const { id } = await context.params;
    const body = await request.json();
    const action = body?.action;

    if (action === 'approve') {
      const result = await approveProposal(id, body.overrides || {});
      return NextResponse.json({ ok: true, ...result });
    }
    if (action === 'reject') {
      const proposal = await rejectProposal(id, body.reviewer_note || '');
      return NextResponse.json({ ok: true, proposal });
    }

    return NextResponse.json({ ok: false, error: 'Invalid action (use approve or reject)' }, { status: 400 });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err.message }, { status: 500 });
  }
}
