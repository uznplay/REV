export function formatForAntigravity(item) {
  const desc = (item.description || item.title || '').replace(/\r?\n/g, ' ').trim();
  if (item.type === 'rule') {
    const trigger = item.trigger_mode === 'always_on' ? 'always_on' : 'model_decision';
    const frontmatter = [
      '---',
      `trigger: ${trigger}`,
      `description: ${JSON.stringify(desc)}`,
      item.globs ? `globs: ${JSON.stringify(item.globs)}` : null,
      `# team-brain-version: ${item.version}`,
      '---',
    ]
      .filter(Boolean)
      .join('\n');
    return {
      relativePath: `rules/${item.slug}.md`,
      content: `${frontmatter}\n\n${item.content.trim()}\n`,
    };
  }

  // skill or lesson -> skills/<slug>/SKILL.md
  const frontmatter = [
    '---',
    `name: ${item.slug}`,
    `description: ${JSON.stringify(desc)}`,
    '---',
  ].join('\n');
  return {
    relativePath: `skills/${item.slug}/SKILL.md`,
    content: `${frontmatter}\n\n${item.content.trim()}\n`,
  };
}

export function formatForCursor(item) {
  const desc = (item.description || item.title || '').replace(/\r?\n/g, ' ').trim();
  const alwaysApply = item.trigger_mode === 'always_on' ? 'true' : 'false';
  const globs = item.globs || '';
  const frontmatter = [
    '---',
    `description: ${JSON.stringify(desc)}`,
    `globs: ${globs}`,
    `alwaysApply: ${alwaysApply}`,
    '---',
  ].join('\n');
  return {
    relativePath: `.cursor/rules/${item.slug}.mdc`,
    content: `${frontmatter}\n\n${item.content.trim()}\n`,
  };
}
