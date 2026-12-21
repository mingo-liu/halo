export function answerLanguages(saved: string, draft: string): string[] {
  const presets = ['简体中文', 'English'];
  const custom = [...new Set([saved, draft])].filter(value => value && !presets.includes(value));
  return ['', ...custom, ...presets];
}
