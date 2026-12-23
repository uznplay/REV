import { NextResponse } from 'next/server';
import { listKnowledge } from '@/lib/supabase';
import { formatForAntigravity, formatForCursor } from '@/lib/formatters';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const ide = (searchParams.get('ide') || 'both').toLowerCase();
    const category = searchParams.get('category') || 'all';
    const items = await listKnowledge({ category });

    const files = [];
    for (const item of items) {
      if (ide === 'antigravity' || ide === 'both') {
        files.push({ ide: 'antigravity', slug: item.slug, version: item.version, ...formatForAntigravity(item) });
      }
      if (ide === 'cursor' || ide === 'both') {
        files.push({ ide: 'cursor', slug: item.slug, version: item.version, ...formatForCursor(item) });
      }
    }

    return NextResponse.json({
      ok: true,
      count: items.length,
      syncedAt: new Date().toISOString(),
      items,
      files,
    });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err.message }, { status: 500 });
  }
}
