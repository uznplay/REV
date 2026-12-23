import { createClient } from '@supabase/supabase-js';

const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/^\uFEFF/, '').trim();
const supabaseKey = (process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || '').replace(/^\uFEFF/, '').trim();

if (!supabaseUrl || !supabaseKey) {
  throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY');
}

export const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false },
});

export function normalizeSlug(input) {
  return String(input || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || `item-${Date.now()}`;
}

export async function listKnowledge({ category, type, query } = {}) {
  let req = supabase
    .from('knowledge_items')
    .select('*')
    .order('updated_at', { ascending: false });

  if (category && category !== 'all') req = req.eq('category', category);
  if (type && type !== 'all') req = req.eq('type', type);
  if (query) {
    const q = String(query).trim();
    if (q) {
      req = req.or(`title.ilike.%${q}%,description.ilike.%${q}%,content.ilike.%${q}%,category.ilike.%${q}%,slug.ilike.%${q}%`);
    }
  }
  const { data, error } = await req;
  if (error) throw error;
  return data || [];
}

export async function listProposals({ status = 'all' } = {}) {
  let req = supabase
    .from('proposals')
    .select('*')
    .order('updated_at', { ascending: false });
  if (status && status !== 'all') req = req.eq('status', status);
  const { data, error } = await req;
  if (error) throw error;
  return data || [];
}

export async function createOrMergeProposal(input) {
  const slug = normalizeSlug(input.slug || input.title);
  const type = ['skill', 'rule', 'lesson'].includes(input.type) ? input.type : 'skill';
  const category = normalizeSlug(input.category || 'general') || 'general';
  const triggerMode = input.trigger_mode === 'always_on' ? 'always_on' : 'model_decision';

  const { data: existing } = await supabase
    .from('proposals')
    .select('*')
    .eq('slug', slug)
    .eq('status', 'pending')
    .limit(1)
    .maybeSingle();

  if (existing) {
    const { data, error } = await supabase
      .from('proposals')
      .update({
        title: input.title || existing.title,
        type,
        category,
        description: input.description ?? existing.description,
        content: input.content,
        trigger_mode: triggerMode,
        globs: input.globs ?? existing.globs,
        reason: input.reason || existing.reason,
        source_ide: input.source_ide || existing.source_ide,
        author_name: input.author_name || existing.author_name,
        merge_count: (existing.merge_count || 1) + 1,
        updated_at: new Date().toISOString(),
      })
      .eq('id', existing.id)
      .select()
      .single();
    if (error) throw error;
    return { proposal: data, merged: true };
  }

  const { data, error } = await supabase
    .from('proposals')
    .insert({
      slug,
      title: input.title || slug,
      type,
      category,
      description: input.description || '',
      content: input.content,
      trigger_mode: triggerMode,
      globs: input.globs || '',
      reason: input.reason || '',
      source_ide: input.source_ide || 'antigravity',
      author_name: input.author_name || 'member',
      status: 'pending',
    })
    .select()
    .single();

  if (error) throw error;
  return { proposal: data, merged: false };
}

export async function approveProposal(proposalId, overrides = {}) {
  const { data: proposal, error: pErr } = await supabase
    .from('proposals')
    .select('*')
    .eq('id', proposalId)
    .single();
  if (pErr || !proposal) throw pErr || new Error('Proposal not found');

  const slug = normalizeSlug(overrides.slug || proposal.slug);
  const title = overrides.title ?? proposal.title;
  const type = ['skill', 'rule', 'lesson'].includes(overrides.type) ? overrides.type : proposal.type;
  const category = normalizeSlug(overrides.category ?? proposal.category) || 'general';
  const description = overrides.description ?? proposal.description ?? '';
  const content = overrides.content ?? proposal.content;
  const triggerMode = (overrides.trigger_mode ?? proposal.trigger_mode) === 'always_on' ? 'always_on' : 'model_decision';
  const globs = overrides.globs ?? proposal.globs ?? '';
  const reviewerNote = overrides.reviewer_note ?? '';

  const { data: currentItem } = await supabase
    .from('knowledge_items')
    .select('*')
    .eq('slug', slug)
    .maybeSingle();

  let savedItem;
  if (currentItem) {
    const nextVersion = (currentItem.version || 1) + 1;
    const { data, error } = await supabase
      .from('knowledge_items')
      .update({
        title,
        type,
        category,
        description,
        content,
        trigger_mode: triggerMode,
        globs,
        version: nextVersion,
        updated_by: proposal.author_name || 'boss',
        updated_at: new Date().toISOString(),
      })
      .eq('id', currentItem.id)
      .select()
      .single();
    if (error) throw error;
    savedItem = data;
  } else {
    const { data, error } = await supabase
      .from('knowledge_items')
      .insert({
        slug,
        title,
        type,
        category,
        description,
        content,
        trigger_mode: triggerMode,
        globs,
        version: 1,
        updated_by: proposal.author_name || 'boss',
      })
      .select()
      .single();
    if (error) throw error;
    savedItem = data;
  }

  await supabase.from('item_revisions').insert({
    item_id: savedItem.id,
    version: savedItem.version,
    content: savedItem.content,
    approved_by: overrides.approved_by || 'boss',
  });

  const { data: updatedProposal, error: upErr } = await supabase
    .from('proposals')
    .update({
      status: 'approved',
      reviewer_note: reviewerNote,
      reviewed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', proposalId)
    .select()
    .single();
  if (upErr) throw upErr;

  return { item: savedItem, proposal: updatedProposal };
}

export async function rejectProposal(proposalId, reviewerNote = '') {
  const { data, error } = await supabase
    .from('proposals')
    .update({
      status: 'rejected',
      reviewer_note: reviewerNote,
      reviewed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', proposalId)
    .select()
    .single();
  if (error) throw error;
  return data;
}
