import { NextResponse } from 'next/server';
import { listKnowledge, normalizeSlug, supabase } from '@/lib/supabase';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const items = await listKnowledge({
      category: searchParams.get('category') || 'all',
      type: searchParams.get('type') || 'all',
      query: searchParams.get('q') || '',
    });
    return NextResponse.json({ ok: true, items });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err.message }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json();
    const slug = normalizeSlug(body.slug || body.title);
    const { data, error } = await supabase
      .from('knowledge_items')
      .upsert(
        {
          slug,
          title: body.title || slug,
          type: ['skill', 'rule', 'lesson'].includes(body.type) ? body.type : 'skill',
          category: normalizeSlug(body.category || 'general') || 'general',
          description: body.description || '',
          content: body.content || '',
          trigger_mode: body.trigger_mode === 'always_on' ? 'always_on' : 'model_decision',
          globs: body.globs || '',
          updated_by: body.updated_by || 'boss',
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'slug' }
      )
      .select()
      .single();
    if (error) throw error;
    return NextResponse.json({ ok: true, item: data });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err.message }, { status: 500 });
  }
}
