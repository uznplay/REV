import { NextResponse } from 'next/server';
import { createOrMergeProposal, listProposals } from '@/lib/supabase';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status') || 'all';
    const proposals = await listProposals({ status });
    return NextResponse.json({ ok: true, proposals });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err.message }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json();
    if (!body?.content || !String(body.content).trim()) {
      return NextResponse.json({ ok: false, error: 'Missing content' }, { status: 400 });
    }
    const result = await createOrMergeProposal(body);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err.message }, { status: 500 });
  }
}
